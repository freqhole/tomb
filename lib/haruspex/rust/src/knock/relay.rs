//! resource-scoped merging of pending knocks received through gossip.
//!
//! callers must authenticate `received_from` and independently derive the
//! friendship and resource membership facts for each entry. this module does
//! not provide a network endpoint or authorize other knock scopes.

use time::{format_description::well_known::Rfc3339, OffsetDateTime};
use uuid::Uuid;

use super::{KnockDirection, KnockRecord, KnockStatus, KnockStore};
use crate::acl::Role;
use crate::error::StoreError;
use crate::protocol::{GossipDigestPendingKnock, WireKnockScope};

/// the authenticated sender's role on exactly one resource.
#[derive(Debug, Clone, Copy)]
pub struct ResourceMembership<'a> {
    pub resource_id: &'a str,
    pub role: Role,
}

/// a newly inserted record and the authenticated immediate sender.
#[derive(Debug, Clone, PartialEq)]
pub struct RelayedKnock {
    pub record: KnockRecord,
    pub received_from: String,
}

#[derive(Debug, thiserror::Error)]
pub enum RelayError {
    #[error("invalid knock id: {0}")]
    InvalidId(#[from] uuid::Error),
    #[error("invalid knock timestamp: {0}")]
    InvalidTimestamp(#[from] time::error::Parse),
    #[error("knock timestamp precedes unix epoch")]
    BeforeUnixEpoch,
    #[error(transparent)]
    Store(#[from] StoreError),
}

/// check authorization facts for one entry without performing any store writes.
///
/// a root role is not implicitly promoted to a resource membership role.
pub fn is_eligible(
    entry: &GossipDigestPendingKnock,
    received_from: &str,
    is_friend: bool,
    membership: Option<ResourceMembership<'_>>,
) -> bool {
    let WireKnockScope::Resource { resource_id, .. } = &entry.scope else {
        return false;
    };
    let Some(membership) = membership else {
        return false;
    };
    is_friend
        && !received_from.trim().is_empty()
        && !entry.node_id.trim().is_empty()
        && received_from != entry.node_id
        && !resource_id.trim().is_empty()
        && resource_id == membership.resource_id
        && matches!(membership.role, Role::Member | Role::Admin)
}

/// merge one authorized entry, returning only a newly inserted record.
///
/// timestamps are converted from RFC3339 to unix seconds, with the original
/// wire timestamp retained in metadata alongside the optional username.
/// attribution comes exclusively from the authenticated immediate sender.
/// UUID and timestamp validation precedes eligibility; pre-epoch timestamps
/// are rejected. ineligible entries are ignored, and errors propagate.
pub async fn merge_entry(
    store: &(impl KnockStore + ?Sized),
    entry: &GossipDigestPendingKnock,
    received_from: &str,
    is_friend: bool,
    membership: Option<ResourceMembership<'_>>,
) -> Result<Option<RelayedKnock>, RelayError> {
    let id = Uuid::parse_str(&entry.knock_id)?;
    let created_at = OffsetDateTime::parse(&entry.knocked_at, &Rfc3339)?.unix_timestamp();
    if created_at < 0 {
        return Err(RelayError::BeforeUnixEpoch);
    }
    if !is_eligible(entry, received_from, is_friend, membership) {
        return Ok(None);
    }
    let mut metadata = serde_json::json!({
        "relayedBy": received_from,
        "knockedAt": entry.knocked_at,
    });
    if let Some(username) = &entry.username {
        metadata["username"] = serde_json::json!(username);
    }
    let record = KnockRecord {
        id,
        node_id: entry.node_id.clone(),
        direction: KnockDirection::Inbound,
        scope: entry.scope.clone().to_store(),
        message: entry.message.clone(),
        status: KnockStatus::Pending,
        created_at,
        processed_at: None,
        processed_by: None,
        decisions: Vec::new(),
        metadata: Some(metadata),
    };
    if !store.merge_knock(record.clone()).await? {
        return Ok(None);
    }
    Ok(Some(RelayedKnock {
        record,
        received_from: received_from.to_owned(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::knock::{sqlite::SqliteKnockStore, KnockScope};
    use crate::sqlite::test_pool;

    fn entry() -> GossipDigestPendingKnock {
        GossipDigestPendingKnock {
            knock_id: "b2e2e8de-4654-4616-b8b5-13277ac3d7cb".into(),
            node_id: "requester".into(),
            username: Some("alice".into()),
            message: "please let me in".into(),
            scope: WireKnockScope::Resource {
                resource_id: "resource-a".into(),
                requested_role: Some(Role::Viewer),
            },
            knocked_at: "1970-01-01T01:00:01.123+01:00".into(),
        }
    }

    fn membership(resource_id: &str, role: Role) -> Option<ResourceMembership<'_>> {
        Some(ResourceMembership { resource_id, role })
    }

    #[tokio::test]
    async fn merges_once_preserving_fields_and_immediate_hop() {
        let store = SqliteKnockStore::new(test_pool().await);
        let entry = entry();
        let role = membership("resource-a", Role::Member);
        let inserted = merge_entry(&store, &entry, "relay-peer", true, role)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(inserted.received_from, "relay-peer");
        assert_eq!(
            inserted.record.id,
            Uuid::parse_str(&entry.knock_id).unwrap()
        );
        assert_eq!(inserted.record.node_id, "requester");
        assert_eq!(inserted.record.message, entry.message);
        assert_eq!(
            inserted.record.metadata,
            Some(serde_json::json!({
                "username": "alice",
                "relayedBy": "relay-peer",
                "knockedAt": "1970-01-01T01:00:01.123+01:00",
            }))
        );
        assert_eq!(inserted.record.created_at, 1);
        assert_eq!(inserted.record.direction, KnockDirection::Inbound);
        assert_eq!(inserted.record.status, KnockStatus::Pending);
        assert_eq!(inserted.record.processed_at, None);
        assert_eq!(inserted.record.processed_by, None);
        assert!(inserted.record.decisions.is_empty());
        assert_eq!(
            inserted.record.scope,
            KnockScope::Resource {
                resource_id: "resource-a".into(),
                requested_role: Some(Role::Viewer),
            }
        );
        assert_eq!(
            store.get_knock(inserted.record.id).await.unwrap(),
            Some(inserted.record.clone())
        );

        let mut replay = entry.clone();
        replay.message = "changed".into();
        replay.username = Some("mallory".into());
        replay.knocked_at = "2020-01-01T00:00:00Z".into();
        assert!(merge_entry(&store, &replay, "another-hop", true, role)
            .await
            .unwrap()
            .is_none());
        assert_eq!(
            store.get_knock(inserted.record.id).await.unwrap(),
            Some(inserted.record)
        );
    }

    #[tokio::test]
    async fn rejects_unauthorized_entries_without_writes() {
        let store = SqliteKnockStore::new(test_pool().await);
        let entry = entry();
        for (sender, friend, role) in [
            ("relay", false, membership("resource-a", Role::Member)),
            ("requester", true, membership("resource-a", Role::Member)),
            ("", true, membership("resource-a", Role::Member)),
            ("  ", true, membership("resource-a", Role::Member)),
            ("relay", true, membership("resource-b", Role::Admin)),
            ("relay", true, membership("resource-a", Role::Viewer)),
            ("relay", true, membership("resource-a", Role::Root)),
            ("relay", true, None),
        ] {
            assert!(!is_eligible(&entry, sender, friend, role));
            assert!(merge_entry(&store, &entry, sender, friend, role)
                .await
                .unwrap()
                .is_none());
        }
        for scope in [
            WireKnockScope::Browse,
            WireKnockScope::Account {
                requested_username: None,
            },
            WireKnockScope::Resource {
                resource_id: "  ".into(),
                requested_role: None,
            },
        ] {
            let mut invalid = entry.clone();
            invalid.scope = scope;
            assert!(merge_entry(
                &store,
                &invalid,
                "relay",
                true,
                membership("resource-a", Role::Admin)
            )
            .await
            .unwrap()
            .is_none());
        }
        let mut invalid = entry.clone();
        invalid.node_id = " ".into();
        assert!(merge_entry(
            &store,
            &invalid,
            "relay",
            true,
            membership("resource-a", Role::Admin)
        )
        .await
        .unwrap()
        .is_none());
        assert!(store.list_all().await.unwrap().is_empty());
        assert!(is_eligible(
            &entry,
            "relay",
            true,
            membership("resource-a", Role::Admin)
        ));
    }

    #[tokio::test]
    async fn malformed_fields_and_store_conflicts_are_errors() {
        let pool = test_pool().await;
        let store = SqliteKnockStore::new(pool.clone());
        let role = membership("resource-a", Role::Member);
        let mut invalid = entry();
        invalid.knock_id = "not-a-uuid".into();
        assert!(matches!(
            merge_entry(&store, &invalid, "relay", true, role).await,
            Err(RelayError::InvalidId(_))
        ));
        invalid = entry();
        invalid.knocked_at = "not-a-timestamp".into();
        assert!(matches!(
            merge_entry(&store, &invalid, "relay", true, role).await,
            Err(RelayError::InvalidTimestamp(_))
        ));
        assert!(store.list_all().await.unwrap().is_empty());

        let original = entry();
        merge_entry(&store, &original, "relay", true, role)
            .await
            .unwrap()
            .unwrap();
        let mut conflict = original;
        conflict.node_id = "different-requester".into();
        assert!(matches!(
            merge_entry(&store, &conflict, "relay", true, role).await,
            Err(RelayError::Store(StoreError::Conflict(_)))
        ));
        pool.close().await;
        assert!(matches!(
            merge_entry(&store, &entry(), "relay", true, role).await,
            Err(RelayError::Store(StoreError::Database(_)))
        ));
    }

    #[tokio::test]
    async fn membership_is_scoped_per_entry_and_username_is_optional() {
        let store = SqliteKnockStore::new(test_pool().await);
        let mut second = entry();
        second.username = None;
        second.scope = WireKnockScope::Resource {
            resource_id: "resource-b".into(),
            requested_role: None,
        };
        assert!(merge_entry(
            &store,
            &second,
            "relay",
            true,
            membership("resource-a", Role::Admin),
        )
        .await
        .unwrap()
        .is_none());
        assert!(store.list_all().await.unwrap().is_empty());
        let inserted = merge_entry(
            &store,
            &second,
            "relay",
            true,
            membership("resource-b", Role::Admin),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(
            inserted.record.metadata,
            Some(serde_json::json!({
                "relayedBy": "relay",
                "knockedAt": "1970-01-01T01:00:01.123+01:00",
            }))
        );
        assert_eq!(
            store.get_knock(inserted.record.id).await.unwrap(),
            Some(inserted.record)
        );
    }

    #[tokio::test]
    async fn rfc3339_timestamp_cases_match_wire_contract() {
        let store = SqliteKnockStore::new(test_pool().await);
        let role = membership("resource-a", Role::Member);
        for (index, (timestamp, seconds)) in [
            ("1970-01-01t00:00:00z", 0),
            ("1970-01-01T01:00:00.000000001+01:00", 0),
            ("2026-12-18T12:34:56.123456789+02:30", 1_797_588_296),
            ("2017-01-01T00:59:60.123+01:00", 1_483_228_799),
        ]
        .into_iter()
        .enumerate()
        {
            let mut wire = entry();
            wire.knock_id = Uuid::from_u128(index as u128 + 1).to_string();
            wire.node_id = format!("requester-{index}");
            wire.knocked_at = timestamp.into();
            let merged = merge_entry(&store, &wire, "relay", true, role)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(merged.record.created_at, seconds, "{timestamp}");
            assert_eq!(merged.record.metadata.unwrap()["knockedAt"], timestamp);
        }

        for timestamp in [
            "2026-02-29T00:00:00Z",
            "2026-01-01",
            "2026-01-01T00:00:00",
            "2026-01-01T00:00:00+00:60",
            "2026-01-01T00:00:60Z",
            "2016-12-31T23:59:60Z\n",
        ] {
            let mut wire = entry();
            wire.knocked_at = timestamp.into();
            assert!(
                matches!(
                    merge_entry(&store, &wire, "relay", true, role).await,
                    Err(RelayError::InvalidTimestamp(_))
                ),
                "{timestamp:?}"
            );
        }

        for timestamp in [
            "1969-12-31T23:59:59.999Z",
            "1969-12-31T23:59:59.999999999Z",
            "1970-01-01T00:59:59.999+01:00",
        ] {
            let mut wire = entry();
            wire.knocked_at = timestamp.into();
            assert!(
                matches!(
                    merge_entry(&store, &wire, "relay", true, role).await,
                    Err(RelayError::BeforeUnixEpoch)
                ),
                "{timestamp}"
            );
        }
        assert_eq!(store.list_all().await.unwrap().len(), 4);
    }

    #[tokio::test]
    async fn validates_before_eligibility_without_writing() {
        let store = SqliteKnockStore::new(test_pool().await);
        let mut wire = entry();
        wire.knock_id = "invalid".into();
        assert!(matches!(
            merge_entry(&store, &wire, "relay", false, None).await,
            Err(RelayError::InvalidId(_))
        ));
        wire = entry();
        wire.knocked_at = "invalid".into();
        assert!(matches!(
            merge_entry(&store, &wire, "relay", false, None).await,
            Err(RelayError::InvalidTimestamp(_))
        ));
        wire.knocked_at = "1969-12-31T23:59:59.999Z".into();
        assert!(matches!(
            merge_entry(&store, &wire, "relay", false, None).await,
            Err(RelayError::BeforeUnixEpoch)
        ));
        assert!(store.list_all().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn uuid_aliases_match_rust_parser() {
        let store = SqliteKnockStore::new(test_pool().await);
        let role = membership("resource-a", Role::Member);
        let mut wire = entry();
        let canonical = "550e8400-e29b-41d4-a716-446655440000";
        for (index, alias) in [
            "550e8400e29b41d4a716446655440000",
            "{550e8400-e29b-41d4-a716-446655440000}",
            "urn:uuid:550e8400-e29b-41d4-a716-446655440000",
            "URN:UUID:550e8400-e29b-41d4-a716-446655440000",
            "550E8400-E29B-41D4-A716-446655440000",
        ]
        .into_iter()
        .enumerate()
        {
            wire.knock_id = alias.into();
            let result = merge_entry(&store, &wire, "relay", true, role)
                .await
                .unwrap();
            if index == 0 {
                assert_eq!(result.unwrap().record.id.to_string(), canonical);
            } else {
                assert!(result.is_none());
            }
        }
        for invalid in [
            "not-a-uuid",
            "550e8400-e29b-41d4-a716-44665544000z",
            "550e8400-e29b-41d4-a716-446655440000\n",
        ] {
            wire.knock_id = invalid.into();
            assert!(matches!(
                merge_entry(&store, &wire, "relay", true, role).await,
                Err(RelayError::InvalidId(_))
            ));
        }
        wire.knock_id = "00000000-0000-0000-0000-000000000000".into();
        wire.node_id = "another-requester".into();
        assert_eq!(
            merge_entry(&store, &wire, "relay", true, role)
                .await
                .unwrap()
                .unwrap()
                .record
                .id,
            Uuid::nil()
        );
    }
}
