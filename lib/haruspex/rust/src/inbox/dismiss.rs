use crate::record::{ExtRegistry, RecordLimits};
use crate::social::{
    authorize, AppGrantBody, AuthorizationDecision, AuthorizationPolicy, Caller, Scope, Verb,
};

use super::{InboxAction, InboxState, InboxStore, InboxStoreError, NO_EXPIRY_AT};

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum InboxWriteError {
    Denied,
    NeedsPrompt,
    InvalidAction,
    Unavailable,
    Store(InboxStoreError),
}

/// the caller and authorization data must come from trusted app-owned providers.
// public signature; a params struct is listed for a later api change.
#[allow(clippy::too_many_arguments)]
pub async fn dispatch_inbox_authorized(
    caller: &Caller,
    id: &str,
    expected_rev: u64,
    action: InboxAction,
    now: i64,
    policy: &AuthorizationPolicy,
    grants: &[AppGrantBody],
    registry: &ExtRegistry,
    limits: RecordLimits,
    store: &dyn InboxStore,
) -> Result<(), InboxWriteError> {
    let check =
        |scope: &Scope, verb| match authorize(policy, grants, registry, caller, scope, verb, now) {
            AuthorizationDecision::Allow => Ok(()),
            AuthorizationDecision::Deny => Err(InboxWriteError::Denied),
            AuthorizationDecision::NeedsPrompt => Err(InboxWriteError::NeedsPrompt),
        };
    let dataset = Scope::Dataset {
        name: "inbox".to_owned(),
    };
    check(&dataset, Verb::Read)?;
    check(&dataset, Verb::Write)?;
    if action != InboxAction::Dismiss {
        return Err(InboxWriteError::Unavailable);
    }
    let item = store
        .get(id)
        .await
        .map_err(InboxWriteError::Store)?
        .ok_or(InboxWriteError::Store(InboxStoreError::NotFound))?;
    item.validate_with_policy(limits, registry)
        .map_err(|_| InboxWriteError::Store(InboxStoreError::InvalidItem))?;
    for (namespace, _) in item.ext.namespaces() {
        let scope = Scope::ExtNamespace {
            namespace: namespace.clone(),
        };
        check(&scope, Verb::Read)?;
        check(&scope, Verb::Write)?;
    }
    if item.envelope.rev != expected_rev {
        return Err(InboxWriteError::Store(InboxStoreError::RevisionConflict));
    }
    if item.envelope.deleted_at.is_some()
        || (item.expires_at != NO_EXPIRY_AT && item.expires_at <= now)
        || !item.actions.contains(&InboxAction::Dismiss)
    {
        return Err(InboxWriteError::InvalidAction);
    }
    store
        .set_state(id, expected_rev, InboxState::Dismissed, now)
        .await
        .map_err(InboxWriteError::Store)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::PeerKey;
    use crate::inbox::{InboxItem, MemoryInboxStore, SocialInboxStore};
    use crate::social::{ScopedVerb, SqliteSocialStore, UnlistedAppPolicy};
    use std::sync::Arc;

    #[tokio::test]
    async fn dismiss_requires_scopes_and_revision() {
        let value: serde_json::Value =
            serde_json::from_str(include_str!("../../fixtures/inbox/item-record.json")).unwrap();
        let item: InboxItem = serde_json::from_value(value).unwrap();
        let store = MemoryInboxStore::new();
        store.insert_received(&item).await.unwrap();
        let caller = Caller::new("reader");
        let policy = AuthorizationPolicy {
            unlisted: UnlistedAppPolicy::Deny,
            ..Default::default()
        };
        let registry = ExtRegistry::standard();
        let dataset = Scope::Dataset {
            name: "inbox".into(),
        };
        let namespace = Scope::ExtNamespace {
            namespace: "app.future".into(),
        };
        let mut grants = vec![AppGrantBody::new(
            "reader",
            vec![
                ScopedVerb::new(dataset.clone(), Verb::Read),
                ScopedVerb::new(dataset, Verb::Write),
                ScopedVerb::new(namespace.clone(), Verb::Read),
            ],
            1,
            None,
        )];
        assert_eq!(
            dispatch_inbox_authorized(
                &caller,
                &item.envelope.id,
                1,
                InboxAction::Dismiss,
                100,
                &policy,
                &grants,
                &registry,
                RecordLimits::default(),
                &store
            )
            .await,
            Err(InboxWriteError::Denied)
        );
        assert_eq!(
            store.get(&item.envelope.id).await.unwrap(),
            Some(item.clone())
        );
        grants.push(AppGrantBody::new(
            "reader",
            vec![ScopedVerb::new(namespace, Verb::Write)],
            1,
            None,
        ));
        assert_eq!(
            dispatch_inbox_authorized(
                &caller,
                &item.envelope.id,
                1,
                InboxAction::Dismiss,
                100,
                &policy,
                &grants,
                &registry,
                RecordLimits::default(),
                &store
            )
            .await,
            Ok(())
        );
        let dismissed = store.get(&item.envelope.id).await.unwrap().unwrap();
        assert_eq!(dismissed.state, InboxState::Dismissed);
        assert_eq!(dismissed.envelope.rev, 2);
        assert_eq!(
            dispatch_inbox_authorized(
                &caller,
                &item.envelope.id,
                1,
                InboxAction::Dismiss,
                100,
                &policy,
                &grants,
                &registry,
                RecordLimits::default(),
                &store
            )
            .await,
            Err(InboxWriteError::Store(InboxStoreError::RevisionConflict))
        );
        assert_eq!(store.get(&item.envelope.id).await.unwrap(), Some(dismissed));
    }

    #[tokio::test]
    async fn sqlite_dismissal_survives_reopen() {
        let value: serde_json::Value =
            serde_json::from_str(include_str!("../../fixtures/inbox/item-record.json")).unwrap();
        let item: InboxItem = serde_json::from_value(value).unwrap();
        let pool = crate::testing::open_in_memory().await;
        let peer = PeerKey::parse(
            "ed25519-v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        )
        .unwrap();
        let make_store = || {
            SocialInboxStore::new(
                Arc::new(SqliteSocialStore::new(pool.clone(), peer.clone()).unwrap()),
                RecordLimits::default(),
                ExtRegistry::standard(),
                RecordLimits::new(160_000, 20),
            )
        };
        let store = make_store();
        store.insert_received(&item).await.unwrap();
        let caller = Caller::new("reader");
        let policy = AuthorizationPolicy {
            unlisted: UnlistedAppPolicy::Deny,
            ..Default::default()
        };
        let registry = ExtRegistry::standard();
        let grants = vec![AppGrantBody::new(
            "reader",
            vec![
                ScopedVerb::new(
                    Scope::Dataset {
                        name: "inbox".into(),
                    },
                    Verb::Read,
                ),
                ScopedVerb::new(
                    Scope::Dataset {
                        name: "inbox".into(),
                    },
                    Verb::Write,
                ),
                ScopedVerb::new(
                    Scope::ExtNamespace {
                        namespace: "app.future".into(),
                    },
                    Verb::Read,
                ),
                ScopedVerb::new(
                    Scope::ExtNamespace {
                        namespace: "app.future".into(),
                    },
                    Verb::Write,
                ),
            ],
            1,
            None,
        )];
        dispatch_inbox_authorized(
            &caller,
            &item.envelope.id,
            1,
            InboxAction::Dismiss,
            100,
            &policy,
            &grants,
            &registry,
            RecordLimits::default(),
            &store,
        )
        .await
        .unwrap();
        let restored = make_store().get(&item.envelope.id).await.unwrap().unwrap();
        assert_eq!(restored.state, InboxState::Dismissed);
        assert_eq!(restored.envelope.rev, 2);
    }
}
