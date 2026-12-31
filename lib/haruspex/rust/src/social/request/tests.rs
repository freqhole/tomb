//! the shared decision fixture's outcome, send and local sections, plus the effect and
//! edge behavior of the incoming path. the ts engine reads the same file.

use std::collections::BTreeMap;

use serde::{Deserialize, Deserializer};
use serde_json::{json, Value};

use crate::friend::{FriendDirection, FriendEdge, FriendStatus};
use crate::identity::PeerKey;
use crate::protocol::FriendzMessage;
use crate::record::{Envelope, Enveloped};
use crate::social::{
    decision_ids_for, effective_policy, record_id_lookup_key, AcceptAction, AcceptCondition,
    AcceptRule, AppGrantBody, AuthorizationPolicy, Caller, DeltaOperation, EffectiveSocialPolicy,
    FriendRequestOutcomeEvent, FriendRequestStatus, IncomingFriendRequest, Introduction,
    OutboundRequestBody, PolicyBounds, Scope, ScopedVerb, SendFriendRequestEvent, SocialPolicy,
    SocialRecord, SocialService, SocialServiceImpl, SocialSnapshot, UnixMillis, Verb,
};

fn present<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(deserializer).map(Some)
}

#[derive(Deserialize)]
struct Fixture {
    local_peer: String,
    remote_peer: String,
    cases: Vec<IncomingCase>,
    outcome_cases: Vec<OutcomeCase>,
    send_cases: Vec<SendCase>,
    local_cases: Vec<LocalCase>,
}

#[derive(Deserialize)]
struct IncomingCase {
    name: String,
    request_id: String,
    expected_claim_id: Option<String>,
    source: String,
    outbound_pending: bool,
    blocked: bool,
    now: i64,
    sent_at: Option<i64>,
    expires_at: Option<i64>,
    ttl_days: u32,
    #[serde(default, deserialize_with = "present")]
    expected_edge: Option<Value>,
    #[serde(default)]
    expected_effects: Option<Vec<Value>>,
}

#[derive(Deserialize)]
struct OutcomeCase {
    name: String,
    request_id: String,
    expected_claim_id: Option<String>,
    outcome: String,
    outbound_pending: bool,
    outbound_expires_at: Option<i64>,
    event_deadline: Option<i64>,
    blocked: bool,
    now: i64,
    expected_claim: Option<String>,
    expected_outbound_status: Option<String>,
    expected_edge: Value,
}

#[derive(Deserialize)]
struct SendCase {
    name: String,
    request_id: String,
    expected_claim_id: String,
    to: String,
    blocked: bool,
    already_friend: bool,
    pending_outbound: bool,
    now: i64,
    ttl_days: u32,
    introduction: Introduction,
    expected_claim: String,
    expected_outbound: Option<ExpectedOutbound>,
    expected_effects: Vec<Value>,
}

#[derive(Deserialize)]
struct ExpectedOutbound {
    status: String,
    sent_at: i64,
    expires_at: i64,
}

#[derive(Deserialize)]
struct LocalCase {
    name: String,
    command: String,
    existing_edge: Option<ExistingEdge>,
    now: i64,
    expected_edge: Value,
}

#[derive(Deserialize)]
struct ExistingEdge {
    status: String,
    deleted: bool,
}

fn fixture() -> Fixture {
    serde_json::from_str(include_str!(
        "../../../fixtures/social/request-transitions.json"
    ))
    .unwrap()
}

pub(in crate::social) fn key(text: &str) -> PeerKey {
    PeerKey::parse(text).unwrap()
}

fn grant() -> Enveloped<AppGrantBody> {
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
    .unwrap()
}

pub(in crate::social) fn snapshot(local: &str) -> SocialSnapshot {
    SocialSnapshot {
        local_peer: key(local),
        policy: SocialPolicy::default(),
        edges: Vec::new(),
        pending_requests: Vec::new(),
        outbound_requests: Vec::new(),
        relayed_requests: Vec::new(),
        relayed_outcomes: Vec::new(),
        rate_windows: Vec::new(),
        relay_items: Vec::new(),
        app_grants: vec![grant()],
        group_memberships: None,
    }
}

pub(in crate::social) fn policy(
    ttl_days: u32,
    rules: Option<Vec<AcceptRule>>,
) -> EffectiveSocialPolicy {
    let mut persisted = SocialPolicy::default();
    persisted.apps = AuthorizationPolicy::default();
    persisted.relay.ttl_days = ttl_days;
    if let Some(rules) = rules {
        persisted.accept.rules = rules;
    }
    effective_policy(&persisted, &PolicyBounds::default()).unwrap()
}

fn edge(peer: &PeerKey, status: FriendStatus, deleted: bool) -> FriendEdge {
    let mut edge = FriendEdge::new(
        "existing-edge",
        Some(peer.clone()),
        None,
        status,
        FriendDirection::Inbound,
        1,
    );
    if deleted {
        edge.deleted_at = Some(1);
    }
    edge
}

fn outbound(id: &str, to: &PeerKey, expires_at: Option<i64>) -> Enveloped<OutboundRequestBody> {
    Enveloped::new(
        Envelope::new(id, 1).unwrap(),
        OutboundRequestBody::new(
            to.clone(),
            UnixMillis::new(1).unwrap(),
            expires_at.map(|value| UnixMillis::new(value).unwrap()),
            FriendRequestStatus::Pending,
        ),
    )
    .unwrap()
}

pub(in crate::social) fn claim_ids(
    event_key: &str,
    kind: &str,
    peer: &PeerKey,
    request_id: &str,
) -> crate::social::DecisionIds {
    decision_ids_for(event_key, kind, peer, request_id, None).unwrap()
}

/// the claim a decision took must carry the id and target the shared fixture names.
fn assert_claim_id(decision: &crate::social::Decision, expected_id: Option<&str>, name: &str) {
    let Some(expected_id) = expected_id else {
        assert!(decision.delta.claim.is_none(), "{name}: expected no claim");
        return;
    };
    let claim = decision.delta.claim.as_ref().unwrap();
    assert_eq!(claim.id.as_str(), expected_id, "{name}");
    assert_eq!(
        Some(claim.target.as_str()),
        expected_id.strip_prefix("claim/"),
        "{name}"
    );
}

/// the edge shape the shared fixture uses for a delta's friend-edge upsert.
pub(in crate::social) fn edge_operation(operations: &[DeltaOperation]) -> Value {
    operations
        .iter()
        .find_map(|operation| match operation {
            DeltaOperation::Upsert {
                record: SocialRecord::FriendEdge(edge),
            } => Some(json!({
                "status": edge.status.as_str(),
                "direction": edge.direction.as_str(),
                "rev": edge.rev,
                "deleted": edge.deleted_at.is_some(),
            })),
            _ => None,
        })
        .unwrap_or(Value::Null)
}

pub(in crate::social) fn service() -> SocialServiceImpl {
    SocialServiceImpl::default()
}

pub(in crate::social) fn caller() -> Caller {
    Caller::new("tester")
}

#[test]
fn incoming_edge_and_effect_expectations_match_shared_fixture() {
    let fixture = fixture();
    let local = key(&fixture.local_peer);
    let remote = key(&fixture.remote_peer);
    for case in fixture.cases {
        if case.expected_edge.is_none() && case.expected_effects.is_none() {
            continue;
        }
        let mut stored = snapshot(&fixture.local_peer);
        if case.blocked {
            stored
                .edges
                .push(edge(&remote, FriendStatus::Blocked, false));
        }
        if case.outbound_pending {
            stored.outbound_requests.push(outbound(
                &format!("outbound-{}", case.request_id),
                &remote,
                None,
            ));
        }
        let event: IncomingFriendRequest = serde_json::from_value(json!({
            "request_id": case.request_id,
            "from": fixture.remote_peer,
            "introduction": {"name": "peer", "bio": null, "avatar": null, "accent": null,
                "message": "hello", "via": null, "vouched_by": null},
            "sent_at": case.sent_at,
            "expires_at": case.expires_at,
            "relayed_by": null,
            "source": case.source,
        }))
        .unwrap();
        let ids = claim_ids(
            &format!("event-{}", case.request_id),
            "incoming_friend_request",
            &remote,
            &case.request_id,
        );
        let decision = service()
            .incoming_friend_request(
                &caller(),
                &stored,
                &event,
                &policy(case.ttl_days, None),
                UnixMillis::new(case.now).unwrap(),
                &ids,
            )
            .unwrap();
        assert_claim_id(&decision, case.expected_claim_id.as_deref(), &case.name);
        if let Some(expected) = &case.expected_edge {
            assert_eq!(
                &edge_operation(&decision.delta.operations),
                expected,
                "{}",
                case.name
            );
        }
        if let Some(expected) = &case.expected_effects {
            let actual: Vec<Value> = decision
                .effects
                .iter()
                .map(|effect| effect.kind.clone())
                .collect();
            assert_eq!(&actual, expected, "{}", case.name);
        }
        let _ = &local;
    }
}

#[test]
fn outcome_cases_match_shared_fixture() {
    let fixture = fixture();
    let remote = key(&fixture.remote_peer);
    for case in fixture.outcome_cases {
        let mut stored = snapshot(&fixture.local_peer);
        if case.blocked {
            stored
                .edges
                .push(edge(&remote, FriendStatus::Blocked, false));
        }
        if case.outbound_pending {
            stored.outbound_requests.push(outbound(
                &case.request_id,
                &remote,
                case.outbound_expires_at,
            ));
        }
        let event: FriendRequestOutcomeEvent = serde_json::from_value(json!({
            "request_id": case.request_id,
            "from": fixture.remote_peer,
            "resolved_by": fixture.remote_peer,
            "outcome": case.outcome,
            "resolved_at": case.now,
            "request_deadline": case.event_deadline,
        }))
        .unwrap();
        let decision = service()
            .friend_request_outcome(
                &caller(),
                &stored,
                &event,
                &policy(1, None),
                UnixMillis::new(case.now).unwrap(),
                &claim_ids(
                    &format!("event-{}", case.request_id),
                    "friend_request_outcome",
                    &remote,
                    &case.request_id,
                ),
            )
            .unwrap();
        assert_eq!(
            decision
                .delta
                .claim
                .as_ref()
                .map(|claim| claim.decision.clone()),
            case.expected_claim,
            "{}",
            case.name
        );
        assert_claim_id(&decision, case.expected_claim_id.as_deref(), &case.name);
        assert!(decision.effects.is_empty(), "{}", case.name);
        let updated = decision
            .delta
            .operations
            .iter()
            .find_map(|operation| match operation {
                DeltaOperation::Upsert {
                    record: SocialRecord::OutboundRequest(request),
                } => Some(request.body.status.as_str().to_owned()),
                _ => None,
            });
        assert_eq!(updated, case.expected_outbound_status, "{}", case.name);
        assert_eq!(
            edge_operation(&decision.delta.operations),
            case.expected_edge,
            "{}",
            case.name
        );
    }
}

#[test]
fn send_cases_match_shared_fixture() {
    let fixture = fixture();
    let remote = key(&fixture.remote_peer);
    for case in fixture.send_cases {
        let to = if case.to == "local" {
            key(&fixture.local_peer)
        } else {
            remote.clone()
        };
        let mut stored = snapshot(&fixture.local_peer);
        if case.blocked {
            stored
                .edges
                .push(edge(&remote, FriendStatus::Blocked, false));
        } else if case.already_friend {
            stored
                .edges
                .push(edge(&remote, FriendStatus::Accepted, false));
        }
        if case.pending_outbound {
            stored
                .outbound_requests
                .push(outbound("older-request", &remote, None));
        }
        let event_key = format!("event-{}", case.request_id);
        let decision = service()
            .send_friend_request(
                &caller(),
                &stored,
                &SendFriendRequestEvent {
                    to: to.clone(),
                    introduction: case.introduction.clone(),
                },
                &policy(case.ttl_days, None),
                UnixMillis::new(case.now).unwrap(),
                &claim_ids(&event_key, "send_friend_request", &to, &case.request_id),
            )
            .unwrap();
        assert_claim_id(&decision, Some(&case.expected_claim_id), &case.name);
        assert_eq!(
            decision.delta.claim.as_ref().unwrap().decision,
            case.expected_claim,
            "{}",
            case.name
        );
        let actual: Vec<Value> = decision
            .effects
            .iter()
            .map(|effect| effect.kind.clone())
            .collect();
        assert_eq!(actual, case.expected_effects, "{}", case.name);
        let created = decision
            .delta
            .operations
            .iter()
            .find_map(|operation| match operation {
                DeltaOperation::Upsert {
                    record: SocialRecord::OutboundRequest(request),
                } => Some(request),
                _ => None,
            });
        match (&case.expected_outbound, created) {
            (None, None) => {}
            (Some(expected), Some(request)) => {
                assert_eq!(request.envelope.id, case.request_id, "{}", case.name);
                assert_eq!(request.envelope.rev, 0, "{}", case.name);
                assert_eq!(
                    request.body.status.as_str(),
                    expected.status,
                    "{}",
                    case.name
                );
                assert_eq!(
                    request.body.sent_at.get(),
                    expected.sent_at,
                    "{}",
                    case.name
                );
                assert_eq!(
                    request.body.expires_at.map(UnixMillis::get),
                    Some(expected.expires_at),
                    "{}",
                    case.name
                );
                assert_eq!(request.body.to.key, to, "{}", case.name);
                assert_eq!(
                    decision.effects[0].id.as_str(),
                    format!("{}/effect/0", case.expected_claim_id),
                    "{}",
                    case.name
                );
            }
            _ => panic!("{}: outbound request mismatch", case.name),
        }
    }
}

#[test]
fn send_needs_a_host_supplied_request_id() {
    let fixture = fixture();
    let result = service().send_friend_request(
        &caller(),
        &snapshot(&fixture.local_peer),
        &SendFriendRequestEvent {
            to: key(&fixture.remote_peer),
            introduction: serde_json::from_value(json!({"name": "n"})).unwrap(),
        },
        &policy(1, None),
        UnixMillis::new(1000).unwrap(),
        &crate::social::DecisionIds {
            event_key: "e".to_owned(),
            values: BTreeMap::new(),
        },
    );
    assert!(result.is_err());
}

#[test]
fn local_cases_match_shared_fixture() {
    let fixture = fixture();
    let remote = key(&fixture.remote_peer);
    for case in fixture.local_cases {
        let mut stored = snapshot(&fixture.local_peer);
        if let Some(existing) = &case.existing_edge {
            let status = FriendStatus::parse(&existing.status).unwrap();
            stored.edges.push(edge(&remote, status, existing.deleted));
        }
        let now = UnixMillis::new(case.now).unwrap();
        let mut values = BTreeMap::new();
        values.insert(
            record_id_lookup_key("local-event", "friend_edge", &fixture.remote_peer),
            "new-edge".to_owned(),
        );
        let ids = crate::social::DecisionIds {
            event_key: "local-event".to_owned(),
            values,
        };
        let decision = match case.command.as_str() {
            "block" => {
                service().block_peer(&caller(), &stored, &remote, &policy(1, None), now, &ids)
            }
            _ => service().remove_friend(&caller(), &stored, &remote, &policy(1, None), now),
        }
        .unwrap();
        assert!(decision.delta.claim.is_none(), "{}", case.name);
        assert!(decision.effects.is_empty(), "{}", case.name);
        assert_eq!(
            edge_operation(&decision.delta.operations),
            case.expected_edge,
            "{}",
            case.name
        );
    }
}

#[test]
fn blocking_revives_a_removed_edge_and_needs_an_id_for_a_new_one() {
    let fixture = fixture();
    let remote = key(&fixture.remote_peer);
    let mut stored = snapshot(&fixture.local_peer);
    stored
        .edges
        .push(edge(&remote, FriendStatus::Accepted, true));
    let ids = crate::social::DecisionIds {
        event_key: "e".to_owned(),
        values: BTreeMap::new(),
    };
    let now = UnixMillis::new(2000).unwrap();
    let decision = service()
        .block_peer(&caller(), &stored, &remote, &policy(1, None), now, &ids)
        .unwrap();
    match &decision.delta.operations[0] {
        DeltaOperation::Upsert {
            record: SocialRecord::FriendEdge(edge),
        } => {
            assert_eq!(edge.record_id, "existing-edge");
            assert_eq!(edge.rev, 1);
            assert_eq!(edge.status, FriendStatus::Blocked);
            assert!(edge.deleted_at.is_none());
        }
        other => panic!("unexpected operation: {other:?}"),
    }
    assert!(service()
        .block_peer(
            &caller(),
            &snapshot(&fixture.local_peer),
            &remote,
            &policy(1, None),
            now,
            &ids
        )
        .is_err());
}

#[test]
fn a_policy_rejection_replies_with_friend_reject() {
    let fixture = fixture();
    let remote = key(&fixture.remote_peer);
    let mut stored = snapshot(&fixture.local_peer);
    stored
        .outbound_requests
        .push(outbound("mine", &remote, None));
    let rules = vec![AcceptRule {
        r#when: AcceptCondition::HasOutboundRequest {},
        r#then: AcceptAction::Reject,
    }];
    let event: IncomingFriendRequest = serde_json::from_value(json!({
        "request_id": "req-1",
        "from": fixture.remote_peer,
        "introduction": {"name": "them"},
        "sent_at": 10,
        "source": "direct",
    }))
    .unwrap();
    let decision = service()
        .incoming_friend_request(
            &caller(),
            &stored,
            &event,
            &policy(60, Some(rules)),
            UnixMillis::new(1000).unwrap(),
            &claim_ids("e", "incoming_friend_request", &remote, "req-1"),
        )
        .unwrap();
    assert_eq!(decision.delta.claim.as_ref().unwrap().decision, "rejected");
    assert_eq!(edge_operation(&decision.delta.operations), Value::Null);
    assert_eq!(
        decision.effects[0].kind,
        json!({
            "type": "send",
            "to": fixture.remote_peer,
            "message": {
                "type": "friend-reject",
                "v": 1,
                "fromNodeId": fixture.local_peer,
                "requestId": "req-1",
                "resolvedAt": 1000,
                "requestDeadline": 10 + 60 * 86_400_000_i64,
            },
        })
    );
}

#[test]
fn prune_leaves_removed_records_alone() {
    let fixture = fixture();
    let remote = key(&fixture.remote_peer);
    let mut stored = snapshot(&fixture.local_peer);
    let mut gone = outbound("gone", &remote, Some(5));
    gone.envelope.deleted_at = Some(6);
    stored.outbound_requests.push(gone);
    stored
        .outbound_requests
        .push(outbound("late", &remote, Some(5)));
    let decision = service()
        .prune_expired(
            &caller(),
            &stored,
            &policy(1, None),
            UnixMillis::new(10).unwrap(),
        )
        .unwrap();
    let ids: Vec<String> = decision
        .delta
        .operations
        .iter()
        .map(|operation| match operation {
            DeltaOperation::Tombstone { id, .. } => id.as_str().to_owned(),
            other => panic!("unexpected operation: {other:?}"),
        })
        .collect();
    assert_eq!(ids, vec!["late".to_owned()]);
}

#[test]
fn friend_message_bodies_decode_through_the_protocol_codec() {
    let fixture = fixture();
    let from = key(&fixture.local_peer);
    let introduction: Introduction = serde_json::from_value(json!({
        "name": "n", "bio": "b", "avatar": "data:image/png;base64,AA", "accent": 3, "message": "hi"
    }))
    .unwrap();
    let profile = crate::social::SenderProfile {
        name: "n".to_owned(),
        bio: Some("b".to_owned()),
        avatar: None,
        accent: None,
    };
    let bodies = [
        crate::social::friend_request_body(&from, &introduction, "r1", 10, 20).unwrap(),
        crate::social::friend_outcome_body(&from, true, Some(&profile), "r1", 12, Some(20))
            .unwrap(),
        crate::social::friend_outcome_body(&from, false, None, "r1", 12, None).unwrap(),
    ];
    for body in bodies {
        let message: FriendzMessage = serde_json::from_value(body.clone()).unwrap();
        assert_eq!(serde_json::to_value(&message).unwrap(), body);
    }
}

#[test]
fn claims_at_most_eight_short_registered_ids_in_a_fixed_order() {
    use super::wire::claimed_apps;
    let long = "x".repeat(65);
    let mut registry = vec![
        "k", "j", "i", "h", "g", "f", "e", "d", "c", "b", "a", "a", &long, "",
    ];
    let expected = ["a", "b", "c", "d", "e", "f", "g", "h"];
    assert_eq!(claimed_apps(registry.iter().copied()), expected);
    registry.reverse();
    assert_eq!(claimed_apps(registry.iter().copied()), expected);
    let max = "é".repeat(64);
    assert_eq!(claimed_apps([max.as_str()]), [max]);
    assert_eq!(
        claimed_apps(["\u{e000}", "\u{10000}"]),
        ["\u{10000}", "\u{e000}"]
    );
}

#[test]
fn tolerates_bad_unsigned_app_hints_and_only_reads_eight_entries() {
    use super::wire::request_apps;
    let max = "\u{1f3b5}".repeat(64);
    let long = format!("{max}a");
    let hint = json!(["a", "a", false, "", long, max, "c", "d", "ignored"]);
    assert_eq!(request_apps(Some(&hint)), ["a", max.as_str(), "c", "d"]);
    assert!(request_apps(Some(&json!({"app":"a"}))).is_empty());
}

#[test]
fn a_removal_statement_matches_the_shared_bytes_and_only_its_signing_device_counts() {
    use crate::identity::Ed25519Signer;
    use crate::protocol::codec::FriendSignature;
    use crate::social::{removal_statement_bytes, verify_removal};

    let fixture: Value = serde_json::from_str(include_str!(
        "../../../fixtures/social/friend-remove-statement.json"
    ))
    .unwrap();
    let key = |field: &str| PeerKey::parse(fixture[field].as_str().unwrap()).unwrap();
    let at = fixture["removedAt"].as_i64().unwrap();
    let bytes = removal_statement_bytes(&key("from"), &key("to"), at).unwrap();
    assert_eq!(bytes, fixture["statement"].as_str().unwrap().as_bytes());

    let nancy = Ed25519Signer::from_seed(&[41; 32]);
    let phone = Ed25519Signer::from_seed(&[42; 32]);
    let sluggo = key("to");
    let signed = |signer: &Ed25519Signer, by: Option<PeerKey>| {
        let bytes = removal_statement_bytes(nancy.key(), &sluggo, at).unwrap();
        FriendSignature::new(signer.sign(&bytes), by)
    };
    let own = signed(&nancy, None);
    assert!(verify_removal(&own, nancy.key(), &sluggo, at, nancy.key()));
    assert!(!verify_removal(
        &own,
        nancy.key(),
        &sluggo,
        at + 1,
        nancy.key()
    ));
    assert!(!verify_removal(&own, nancy.key(), &sluggo, at, phone.key()));
    let linked = signed(&phone, Some(phone.key().clone()));
    assert!(verify_removal(
        &linked,
        nancy.key(),
        &sluggo,
        at,
        phone.key()
    ));
    assert!(!verify_removal(
        &linked,
        nancy.key(),
        &sluggo,
        at,
        nancy.key()
    ));
}
