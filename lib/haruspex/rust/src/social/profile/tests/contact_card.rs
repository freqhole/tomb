//! the shared contact-card fixture: when a friend's card and last-seen time are stored, and which
//! accept paths may carry a card onto a new edge. the ts engine reads the same file.

use serde::Deserialize;
use serde_json::{json, Value};

use crate::friend::{FriendDirection, FriendEdge, FriendStatus};
use crate::identity::PeerKey;
use crate::record::{Envelope, Enveloped};
use crate::social::{
    AppGrantBody, ContactCardEvent, ContactCardInput, ContactProfile, DeltaOperation,
    EffectiveSocialPolicy, FriendOutcome, FriendRequestStatus, IncomingFriendRequest,
    IndirectRequestMode, MemorySocialStore, OutboundRequestBody, PartyRef, PendingRequest,
    PolicyBounds, RequestId, Scope, ScopedVerb, SocialDelta, SocialPolicy, SocialRecord,
    SocialRecordKind, SocialRelayEngine, SocialScope, SocialService, SocialSnapshot, SocialStore,
    UnixMillis, Verb,
};

use super::super::super::request::tests::{
    caller, claim_ids, edge_operation, key, service, snapshot,
};

#[derive(Deserialize)]
struct Fixture {
    local_peer: String,
    remote_peer: String,
    other_peer: String,
    card_cases: Vec<CardCase>,
    accept_cases: Vec<AcceptCase>,
    last_seen_cases: Vec<LastSeenCase>,
}

#[derive(Deserialize)]
struct ExistingEdge {
    status: String,
    deleted: bool,
    card: Option<ContactProfile>,
    last_seen_at: Option<i64>,
}

#[derive(Deserialize)]
struct CardInput {
    name: String,
    bio: Option<String>,
    accent: Option<i64>,
}

#[derive(Deserialize)]
struct CardCase {
    name: String,
    existing_edge: Option<ExistingEdge>,
    authenticated: bool,
    card: CardInput,
    now: i64,
    expected: Option<ExpectedCard>,
}

#[derive(Deserialize)]
struct ExpectedCard {
    card: ContactProfile,
    rev: u64,
    updated_at: i64,
}

#[derive(Deserialize)]
struct AcceptCase {
    name: String,
    kind: String,
    source: String,
    card: Option<CardInput>,
    existing_edge: Option<ExistingEdge>,
    expected: AcceptExpected,
}

#[derive(Deserialize)]
struct AcceptExpected {
    edge: Value,
    card: Option<ContactProfile>,
}

#[derive(Deserialize)]
struct LastSeenCase {
    name: String,
    existing_edge: Option<ExistingEdge>,
    now: i64,
    expected: Option<ExpectedLastSeen>,
}

#[derive(Deserialize)]
struct ExpectedLastSeen {
    last_seen_at: i64,
    rev: u64,
    updated_at: i64,
}

fn fixture() -> Fixture {
    serde_json::from_str(include_str!(
        "../../../../fixtures/social/contact-card.json"
    ))
    .unwrap()
}

fn time(value: i64) -> UnixMillis {
    UnixMillis::new(value).unwrap()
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
    edge.card = existing.card.clone();
    edge.last_seen_at = existing.last_seen_at;
    edge
}

fn stored(fixture: &Fixture, existing: &Option<ExistingEdge>) -> SocialSnapshot {
    let mut stored = snapshot(&fixture.local_peer);
    if let Some(existing) = existing {
        stored
            .edges
            .push(existing_edge(&key(&fixture.remote_peer), existing));
    }
    stored
}

fn upserted_edge(operations: &[DeltaOperation]) -> Option<&FriendEdge> {
    operations.iter().find_map(|operation| match operation {
        DeltaOperation::Upsert {
            record: SocialRecord::FriendEdge(edge),
        } => Some(edge),
        _ => None,
    })
}

#[test]
fn card_cases_match_shared_fixture() {
    let fixture = fixture();
    let remote = key(&fixture.remote_peer);
    for case in &fixture.card_cases {
        let event = ContactCardEvent {
            peer: remote.clone(),
            card: ContactCardInput {
                name: case.card.name.clone(),
                bio: case.card.bio.clone(),
                avatar: None,
                accent: case.card.accent,
            },
            authenticated: case.authenticated,
        };
        let decision = service()
            .store_contact_card(
                &caller(),
                &stored(&fixture, &case.existing_edge),
                &event,
                &super::super::super::request::tests::policy(1, None),
                time(case.now),
            )
            .unwrap();
        assert!(decision.delta.claim.is_none(), "{}", case.name);
        assert!(decision.effects.is_empty(), "{}", case.name);
        match &case.expected {
            None => assert!(decision.delta.operations.is_empty(), "{}", case.name),
            Some(expected) => {
                let edge = upserted_edge(&decision.delta.operations).expect(&case.name);
                assert_eq!(edge.card.as_ref(), Some(&expected.card), "{}", case.name);
                assert_eq!(edge.rev, expected.rev, "{}", case.name);
                assert_eq!(edge.updated_at, expected.updated_at, "{}", case.name);
            }
        }
    }
}

#[test]
fn last_seen_cases_match_shared_fixture() {
    let fixture = fixture();
    let remote = key(&fixture.remote_peer);
    for case in &fixture.last_seen_cases {
        let decision = service()
            .record_last_seen(
                &caller(),
                &stored(&fixture, &case.existing_edge),
                &remote,
                &super::super::super::request::tests::policy(1, None),
                time(case.now),
            )
            .unwrap();
        assert!(decision.delta.claim.is_none(), "{}", case.name);
        match &case.expected {
            None => assert!(decision.delta.operations.is_empty(), "{}", case.name),
            Some(expected) => {
                let edge = upserted_edge(&decision.delta.operations).expect(&case.name);
                assert_eq!(
                    edge.last_seen_at,
                    Some(expected.last_seen_at),
                    "{}",
                    case.name
                );
                assert_eq!(edge.rev, expected.rev, "{}", case.name);
                assert_eq!(edge.updated_at, expected.updated_at, "{}", case.name);
            }
        }
    }
}

fn accept_policy() -> EffectiveSocialPolicy {
    let mut persisted = SocialPolicy::default();
    persisted.accept.relayed_requests = IndirectRequestMode::SameAsDirect;
    super::super::super::effective_policy(&persisted, &PolicyBounds::default()).unwrap()
}

fn pending_outbound(remote: &PeerKey) -> Enveloped<OutboundRequestBody> {
    Enveloped::new(
        Envelope::new("req-1", 1).unwrap(),
        OutboundRequestBody::new(
            PartyRef::new(remote.clone(), None),
            time(1),
            None,
            FriendRequestStatus::Pending,
        ),
    )
    .unwrap()
}

fn card_json(card: &Option<CardInput>) -> Value {
    match card {
        None => Value::Null,
        Some(card) => json!({"name": card.name, "bio": card.bio, "accent": card.accent}),
    }
}

fn decide_incoming(fixture: &Fixture, case: &AcceptCase) -> Vec<DeltaOperation> {
    let remote = key(&fixture.remote_peer);
    let mut introduction = card_json(&case.card);
    for (field, value) in [("message", Value::Null), ("via", Value::Null)] {
        introduction[field] = value;
    }
    let relayed_by = (case.source == "relayed").then(|| fixture.other_peer.clone());
    let event: IncomingFriendRequest = serde_json::from_value(json!({
        "request_id": "req-1", "from": fixture.remote_peer, "introduction": introduction,
        "sent_at": 10, "expires_at": null, "relayed_by": relayed_by, "source": case.source,
    }))
    .unwrap();
    let mut state = stored(fixture, &case.existing_edge);
    state.outbound_requests.push(pending_outbound(&remote));
    service()
        .incoming_friend_request(
            &caller(),
            &state,
            &event,
            &accept_policy(),
            time(1000),
            &claim_ids("event", "incoming_friend_request", &remote, "req-1"),
        )
        .unwrap()
        .delta
        .operations
}

fn decide_outcome(fixture: &Fixture, case: &AcceptCase) -> Vec<DeltaOperation> {
    let remote = key(&fixture.remote_peer);
    let event = serde_json::from_value(json!({
        "request_id": "req-1", "from": fixture.remote_peer, "resolved_by": fixture.remote_peer,
        "outcome": if case.kind == "outcome_accepted" { "accepted" } else { "rejected" },
        "resolved_at": 1000, "request_deadline": null, "profile": card_json(&case.card),
    }))
    .unwrap();
    let mut state = stored(fixture, &case.existing_edge);
    state.outbound_requests.push(pending_outbound(&remote));
    service()
        .friend_request_outcome(
            &caller(),
            &state,
            &event,
            &accept_policy(),
            time(1000),
            &claim_ids("event", "friend_request_outcome", &remote, "req-1"),
        )
        .unwrap()
        .delta
        .operations
}

fn pending_record(fixture: &Fixture, case: &AcceptCase) -> SocialRecord {
    let card = case.card.as_ref().unwrap();
    let ext = card.accent.map_or_else(
        || json!({}),
        |accent| json!({"presentation": {"v": 1, "accent": accent}}),
    );
    let relayed_by = (case.source == "relayed").then(|| fixture.other_peer.clone());
    SocialRecord::PendingRequest(
        serde_json::from_value::<PendingRequest>(json!({
            "id": "req-1", "rev": 0, "updated_at": 1, "deleted_at": null, "v": 1,
            "request_id": "req-1",
            "from": {"key": fixture.remote_peer, "card": {
                "display_name": card.name, "bio": card.bio, "ext": ext,
            }},
            "received_at": 1, "status": "pending", "relayed_by": relayed_by,
        }))
        .unwrap(),
    )
}

async fn decide_resolve(fixture: &Fixture, case: &AcceptCase) -> Vec<DeltaOperation> {
    let local = key(&fixture.local_peer);
    let remote = key(&fixture.remote_peer);
    let store = MemorySocialStore::new(local.clone()).unwrap();
    let grant = SocialRecord::AppGrant(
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
    );
    let mut records = vec![grant, pending_record(fixture, case)];
    records.extend(
        case.existing_edge
            .iter()
            .map(|existing| SocialRecord::FriendEdge(existing_edge(&remote, existing))),
    );
    let mut tx = store.begin().await.unwrap();
    tx.apply(SocialDelta {
        operations: records
            .into_iter()
            .map(|record| DeltaOperation::Upsert { record })
            .collect(),
        ..Default::default()
    })
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let scope = SocialScope {
        local_peer: local,
        peers: vec![remote.clone()],
        record_kinds: vec![
            SocialRecordKind::SocialPolicy,
            SocialRecordKind::AppGrant,
            SocialRecordKind::FriendEdge,
            SocialRecordKind::PendingRequest,
        ],
        group_ids: Vec::new(),
    };
    let (result, _) = SocialRelayEngine::new(&store, None)
        .resolve_request(
            &caller(),
            &scope,
            &remote,
            &RequestId::new("req-1").unwrap(),
            FriendOutcome::Accepted,
            time(1000),
            &claim_ids("resolve", "resolve_request", &remote, "req-1"),
        )
        .await
        .unwrap();
    result.decision.delta.operations
}

#[tokio::test]
async fn accept_cases_match_shared_fixture() {
    let fixture = fixture();
    for case in &fixture.accept_cases {
        let operations = match case.kind.as_str() {
            "incoming" => decide_incoming(&fixture, case),
            "resolve" => decide_resolve(&fixture, case).await,
            "outcome_accepted" | "outcome_rejected" => decide_outcome(&fixture, case),
            kind => panic!("unknown accept kind {kind}"),
        };
        assert_eq!(
            edge_operation(&operations),
            case.expected.edge,
            "{}",
            case.name
        );
        let card = upserted_edge(&operations).and_then(|edge| edge.card.clone());
        assert_eq!(card, case.expected.card, "{}", case.name);
    }
}
