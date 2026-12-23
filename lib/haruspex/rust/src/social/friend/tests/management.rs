//! the shared friend-management fixture: alias and tag changes on a friend edge, and the bounds
//! on a stored tag list. the ts engine reads the same file.

use serde::Deserialize;
use serde_json::json;

use crate::friend::{FriendDirection, FriendEdge, FriendStatus};
use crate::identity::PeerKey;
use crate::record::{Envelope, Enveloped};
use crate::social::{
    AppGrantBody, Caller, ContactCardEvent, ContactCardInput, DeltaOperation, MemorySocialStore,
    Scope, ScopedVerb, SocialDelta, SocialError, SocialRecord, SocialRecordKind, SocialRuntime,
    SocialScope, SocialStore, UnixMillis, Verb, LAST_SEEN_MIN_GAP_MS,
};

use super::super::super::request::tests::{caller, key, policy, service, snapshot};

#[derive(Deserialize)]
struct Fixture {
    local_peer: String,
    remote_peer: String,
    command_cases: Vec<CommandCase>,
    tag_list_cases: Vec<TagListCase>,
}

#[derive(Deserialize)]
struct ExistingEdge {
    status: String,
    deleted: bool,
    alias: Option<String>,
    tags: Vec<String>,
}

#[derive(Deserialize)]
struct ExpectedEdge {
    status: String,
    alias: Option<String>,
    tags: Vec<String>,
    rev: u64,
    updated_at: i64,
    deleted: bool,
}

#[derive(Deserialize)]
struct Expected {
    edge: Option<ExpectedEdge>,
    error: Option<String>,
}

#[derive(Deserialize)]
struct CommandCase {
    name: String,
    command: String,
    value: Option<String>,
    existing_edge: Option<ExistingEdge>,
    now: i64,
    expected: Expected,
}

#[derive(Deserialize)]
struct TagListCase {
    name: String,
    tags: Vec<String>,
    valid: bool,
}

fn fixture() -> Fixture {
    serde_json::from_str(include_str!(
        "../../../../fixtures/social/friend-management.json"
    ))
    .unwrap()
}

fn existing_edge(remote: &PeerKey, existing: &ExistingEdge) -> FriendEdge {
    let mut edge = FriendEdge::new(
        "existing-edge",
        Some(remote.clone()),
        None,
        FriendStatus::parse(&existing.status).unwrap(),
        FriendDirection::Inbound,
        1,
    );
    edge.rev = 3;
    edge.updated_at = 100;
    edge.deleted_at = existing.deleted.then_some(100);
    edge.alias = existing.alias.clone();
    edge.tags = existing.tags.clone();
    edge
}

fn decide(
    case: &CommandCase,
    stored: &crate::social::SocialSnapshot,
    remote: &PeerKey,
    now: i64,
) -> Result<crate::social::Decision, SocialError> {
    let now = UnixMillis::new(now).unwrap();
    let policy = policy(1, None);
    let value = case.value.as_deref();
    match case.command.as_str() {
        "set_alias" => service().set_alias(&caller(), stored, remote, value, &policy, now),
        "add_tag" => service().add_tag(&caller(), stored, remote, value.unwrap(), &policy, now),
        "remove_tag" => {
            service().remove_tag(&caller(), stored, remote, value.unwrap(), &policy, now)
        }
        command => panic!("unknown command {command}"),
    }
}

#[test]
fn command_cases_match_shared_fixture() {
    let fixture = fixture();
    let remote = key(&fixture.remote_peer);
    for case in &fixture.command_cases {
        let mut stored = snapshot(&fixture.local_peer);
        if let Some(existing) = &case.existing_edge {
            stored.edges.push(existing_edge(&remote, existing));
        }
        let result = decide(case, &stored, &remote, case.now);
        if let Some(field) = &case.expected.error {
            match result {
                Err(SocialError::InvalidRecord { field: actual, .. }) => {
                    assert_eq!(&actual, field, "{}", case.name)
                }
                other => panic!("{}: expected an invalid record, got {other:?}", case.name),
            }
            continue;
        }
        let decision = result.unwrap_or_else(|error| panic!("{}: {error:?}", case.name));
        assert!(decision.delta.claim.is_none(), "{}", case.name);
        assert!(decision.effects.is_empty(), "{}", case.name);
        let Some(expected) = &case.expected.edge else {
            assert!(decision.delta.operations.is_empty(), "{}", case.name);
            continue;
        };
        let [DeltaOperation::Upsert {
            record: SocialRecord::FriendEdge(edge),
        }] = decision.delta.operations.as_slice()
        else {
            panic!("{}: expected one edge upsert", case.name);
        };
        assert_eq!(edge.status.as_str(), expected.status, "{}", case.name);
        assert_eq!(edge.alias, expected.alias, "{}", case.name);
        assert_eq!(edge.tags, expected.tags, "{}", case.name);
        assert_eq!(edge.rev, expected.rev, "{}", case.name);
        assert_eq!(edge.updated_at, expected.updated_at, "{}", case.name);
        assert_eq!(edge.deleted_at.is_some(), expected.deleted, "{}", case.name);

        // replaying the command on the resulting state changes nothing.
        stored.edges = vec![edge.clone()];
        let replay = decide(case, &stored, &remote, case.now + 1).unwrap();
        assert!(replay.delta.operations.is_empty(), "{}", case.name);
    }
}

#[test]
fn stored_tag_lists_match_shared_fixture() {
    let fixture = fixture();
    let remote = key(&fixture.remote_peer);
    for case in &fixture.tag_list_cases {
        let mut value = serde_json::to_value(FriendEdge::new(
            "edge",
            Some(remote.clone()),
            None,
            FriendStatus::Accepted,
            FriendDirection::Inbound,
            1,
        ))
        .unwrap();
        value["tags"] = json!(case.tags);
        assert_eq!(
            serde_json::from_value::<FriendEdge>(value).is_ok(),
            case.valid,
            "{}",
            case.name
        );
    }
}

#[test]
fn friend_edge_requires_tags_card_and_last_seen() {
    let edge = FriendEdge::new(
        "edge",
        Some(key(&fixture().remote_peer)),
        None,
        FriendStatus::Accepted,
        FriendDirection::Inbound,
        1,
    );
    let complete = serde_json::to_value(&edge).unwrap();
    assert_eq!(
        serde_json::from_value::<FriendEdge>(complete.clone()).unwrap(),
        edge
    );
    for field in ["tags", "card", "last_seen_at"] {
        let mut partial = complete.clone();
        partial.as_object_mut().unwrap().remove(field);
        assert!(
            serde_json::from_value::<FriendEdge>(partial).is_err(),
            "{field}"
        );
    }
    let mut bad_card = complete;
    bad_card["card"] = json!({"name": "a", "unknown": 1});
    assert!(serde_json::from_value::<FriendEdge>(bad_card).is_err());
}

fn grant() -> SocialRecord {
    SocialRecord::AppGrant(
        Enveloped::new(
            Envelope::new("grant", 1).unwrap(),
            AppGrantBody::new(
                "tester",
                vec![ScopedVerb::new(
                    Scope::Dataset {
                        name: "friends".to_owned(),
                    },
                    Verb::Write,
                )],
                1,
                None,
            ),
        )
        .unwrap(),
    )
}

#[tokio::test]
async fn runtime_applies_labels_card_and_last_seen_in_one_transaction_each() {
    let fixture = fixture();
    let local = key(&fixture.local_peer);
    let remote = key(&fixture.remote_peer);
    let store = MemorySocialStore::new(local.clone()).unwrap();
    let edge = FriendEdge::new(
        "edge",
        Some(remote.clone()),
        None,
        FriendStatus::Accepted,
        FriendDirection::Inbound,
        1,
    );
    let mut tx = store.begin().await.unwrap();
    tx.apply(SocialDelta {
        operations: [grant(), SocialRecord::FriendEdge(edge)]
            .into_iter()
            .map(|record| DeltaOperation::Upsert { record })
            .collect(),
        ..Default::default()
    })
    .await
    .unwrap();
    tx.commit().await.unwrap();

    let scope = SocialScope {
        local_peer: local.clone(),
        peers: vec![remote.clone()],
        record_kinds: vec![
            SocialRecordKind::SocialPolicy,
            SocialRecordKind::AppGrant,
            SocialRecordKind::FriendEdge,
        ],
        group_ids: Vec::new(),
    };
    let runtime = SocialRuntime::new(&store, Caller::new("tester"));
    let time = |value| UnixMillis::new(value).unwrap();

    runtime
        .set_alias(&remote, Some(" Slug "), &scope, time(10))
        .await
        .unwrap();
    runtime
        .add_tag(&remote, "family", &scope, time(11))
        .await
        .unwrap();
    runtime
        .add_tag(&remote, "work", &scope, time(12))
        .await
        .unwrap();
    runtime
        .remove_tag(&remote, "family", &scope, time(13))
        .await
        .unwrap();
    runtime
        .store_contact_card(
            &ContactCardEvent {
                peer: remote.clone(),
                card: ContactCardInput {
                    name: "Slug".to_owned(),
                    bio: None,
                    avatar: None,
                    accent: Some(2),
                },
                authenticated: true,
            },
            &scope,
            time(14),
        )
        .await
        .unwrap();
    runtime
        .record_last_seen(&remote, &scope, time(100_000))
        .await
        .unwrap();
    let skipped = runtime
        .record_last_seen(&remote, &scope, time(100_000 + LAST_SEEN_MIN_GAP_MS - 1))
        .await
        .unwrap();
    assert!(skipped.delta.operations.is_empty());

    let mut tx = store.begin().await.unwrap();
    let loaded = tx.load(&scope).await.unwrap();
    tx.rollback().await;
    let edge = &loaded.edges[0];
    assert_eq!(edge.alias.as_deref(), Some("Slug"));
    assert_eq!(edge.tags, ["work"]);
    assert_eq!(
        edge.card.as_ref().map(|card| card.name.as_str()),
        Some("Slug")
    );
    assert_eq!(edge.card.as_ref().and_then(|card| card.accent), Some(2));
    assert_eq!(edge.last_seen_at, Some(100_000));
    assert_eq!((edge.rev, edge.updated_at), (6, 100_000));

    let refused = runtime
        .add_tag(&remote, "bad\ntag", &scope, time(100_001))
        .await;
    assert!(matches!(refused, Err(SocialError::InvalidRecord { field, .. }) if field == "tag"));
    let outside = SocialScope {
        peers: vec![],
        ..scope
    };
    assert!(runtime
        .add_tag(&remote, "x", &outside, time(100_002))
        .await
        .is_err());
}
