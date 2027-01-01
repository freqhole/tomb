mod runtime;

use super::*;
use crate::record::{Envelope, Enveloped};
use crate::social::{
    decision_ids_for, AppGrantBody, AuthorizationPolicy, IndirectRequestMode, OutboundRequestBody,
    PolicyBounds, RequestMode, Scope, ScopedVerb, SocialPolicy, Verb,
};
use serde::Deserialize;

#[derive(Deserialize)]
struct RequestTransitionFixture {
    local_peer: String,
    remote_peer: String,
    cases: Vec<RequestTransitionCase>,
}

#[derive(Deserialize)]
struct RequestTransitionCase {
    name: String,
    request_id: String,
    expected_claim_id: Option<String>,
    source: String,
    request_mode: String,
    relayed_requests: String,
    gossip_invites: String,
    outbound_pending: bool,
    blocked: bool,
    now: i64,
    sent_at: Option<i64>,
    expires_at: Option<i64>,
    ttl_days: u32,
    expected_claim: Option<String>,
    expected_status: Option<String>,
    expected_expires_at: Option<i64>,
}

fn peer() -> crate::identity::PeerKey {
    crate::identity::PeerKey::parse(&format!("ed25519-v1:{}", "ab".repeat(32))).unwrap()
}

fn snapshot(app_grants: Vec<Enveloped<AppGrantBody>>) -> SocialSnapshot {
    SocialSnapshot {
        local_peer: peer(),
        policy: SocialPolicy::default(),
        edges: Vec::new(),
        pending_requests: Vec::new(),
        outbound_requests: Vec::new(),
        relayed_requests: Vec::new(),
        relayed_outcomes: Vec::new(),
        rate_windows: Vec::new(),
        relay_items: Vec::new(),
        app_grants,
        group_memberships: None,
    }
}

fn grant() -> Enveloped<AppGrantBody> {
    Enveloped::new(
        Envelope::new("calendar-grant", 1).unwrap(),
        AppGrantBody::new(
            "calendar",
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

fn effective_policy() -> EffectiveSocialPolicy {
    let mut policy = SocialPolicy::default();
    policy.apps = AuthorizationPolicy::default();
    super::super::effective_policy(&policy, &PolicyBounds::default()).unwrap()
}

#[test]
fn outcome_requires_matching_pending_outbound_request() {
    let service = SocialServiceImpl::default();
    let caller = Caller::new("calendar");
    let policy = effective_policy();
    let now = UnixMillis::new(10).unwrap();
    let remote_peer =
        crate::identity::PeerKey::parse(&format!("ed25519-v1:{}", "bc".repeat(32))).unwrap();
    let remote_peer_text = remote_peer.canonical_text().unwrap();
    let event: FriendRequestOutcomeEvent = serde_json::from_value(serde_json::json!({
        "request_id": "outcome-request",
        "from": remote_peer_text.clone(),
        "resolved_by": remote_peer_text,
        "outcome": "accepted",
        "resolved_at": 10,
        "request_deadline": 20
    }))
    .unwrap();
    let mut stored = snapshot(vec![grant()]);
    stored.outbound_requests.push(
        Enveloped::new(
            Envelope::new("outcome-request", 1).unwrap(),
            OutboundRequestBody::new(
                remote_peer.clone(),
                UnixMillis::new(1).unwrap(),
                Some(UnixMillis::new(20).unwrap()),
                crate::social::FriendRequestStatus::Pending,
            ),
        )
        .unwrap(),
    );

    let decision = service
        .friend_request_outcome(
            &caller,
            &stored,
            &event,
            &policy,
            now,
            &decision_ids_for(
                "outcome-event",
                "friend_request_outcome",
                &remote_peer,
                "outcome-request",
                None,
            )
            .unwrap(),
        )
        .unwrap();
    assert_eq!(decision.delta.claim.as_ref().unwrap().decision, "accepted");
    let updated = decision
        .delta
        .operations
        .iter()
        .find_map(|operation| match operation {
            DeltaOperation::Upsert {
                record: SocialRecord::OutboundRequest(request),
            } => Some(request),
            _ => None,
        });
    let updated = updated.expect("accepted outcome should update outbound request");
    assert_eq!(
        updated.body.status,
        crate::social::FriendRequestStatus::Accepted
    );
    assert_eq!(updated.envelope.rev, 1);

    stored.outbound_requests.clear();
    let decision = service
        .friend_request_outcome(
            &caller,
            &stored,
            &event,
            &policy,
            now,
            &decision_ids_for(
                "outcome-no-pending",
                "friend_request_outcome",
                &remote_peer,
                "outcome-request",
                None,
            )
            .unwrap(),
        )
        .unwrap();
    assert_eq!(
        decision.delta.claim.as_ref().unwrap().decision,
        "drop_without_pending_outbound"
    );
    assert!(decision.delta.operations.is_empty());
}

#[test]
fn incoming_request_transitions_match_shared_fixture() {
    let fixture: RequestTransitionFixture = serde_json::from_str(include_str!(
        "../../../../fixtures/social/request-transitions.json"
    ))
    .unwrap();
    let local_peer = crate::identity::PeerKey::parse(&fixture.local_peer).unwrap();
    let remote_peer = crate::identity::PeerKey::parse(&fixture.remote_peer).unwrap();
    let service = SocialServiceImpl::default();
    let caller = Caller::new("calendar");

    for case in fixture.cases {
        let mut stored = snapshot(vec![grant()]);
        stored.local_peer = local_peer.clone();
        if case.blocked {
            stored.edges.push(crate::friend::FriendEdge::new(
                format!("blocked-{}", case.request_id),
                Some(remote_peer.clone()),
                None,
                crate::friend::FriendStatus::Blocked,
                crate::friend::FriendDirection::Inbound,
                1,
            ));
        }
        if case.outbound_pending {
            let body = OutboundRequestBody::new(
                remote_peer.clone(),
                UnixMillis::new(1).unwrap(),
                None,
                crate::social::FriendRequestStatus::Pending,
            );
            stored.outbound_requests.push(
                Enveloped::new(
                    Envelope::new(format!("outbound-{}", case.request_id), 1).unwrap(),
                    body,
                )
                .unwrap(),
            );
        }

        let event: IncomingFriendRequest = serde_json::from_value(serde_json::json!({
            "request_id": case.request_id.clone(),
            "from": fixture.remote_peer.clone(),
            "introduction": {
                "name": "peer",
                "bio": null,
                "avatar": null,
                "accent": null,
                "message": "hello",
                "via": null,
                "vouched_by": null
            },
            "sent_at": case.sent_at,
            "expires_at": case.expires_at,
            "relayed_by": null,
            "source": case.source.clone()
        }))
        .unwrap();
        let mut persisted_policy = SocialPolicy::default();
        persisted_policy.apps = AuthorizationPolicy::default();
        persisted_policy.request_mode = match case.request_mode.as_str() {
            "everyone" => RequestMode::Everyone,
            "nobody" => RequestMode::Nobody,
            other => panic!("unexpected request mode in {}: {other}", case.name),
        };
        persisted_policy.accept.relayed_requests = match case.relayed_requests.as_str() {
            "same_as_direct" => IndirectRequestMode::SameAsDirect,
            "drop" => IndirectRequestMode::Drop,
            other => panic!("unexpected relayed request mode in {}: {other}", case.name),
        };
        persisted_policy.accept.gossip_invites = match case.gossip_invites.as_str() {
            "same_as_direct" => IndirectRequestMode::SameAsDirect,
            "drop" => IndirectRequestMode::Drop,
            other => panic!("unexpected gossip invite mode in {}: {other}", case.name),
        };
        persisted_policy.relay.ttl_days = case.ttl_days;
        let policy =
            super::super::effective_policy(&persisted_policy, &PolicyBounds::default()).unwrap();
        let now = UnixMillis::new(case.now).unwrap();
        let decision = service
            .incoming_friend_request(
                &caller,
                &stored,
                &event,
                &policy,
                now,
                &decision_ids_for(
                    &format!("event-{}", case.request_id),
                    "incoming_friend_request",
                    &remote_peer,
                    &case.request_id,
                    None,
                )
                .unwrap(),
            )
            .unwrap();

        match &case.expected_claim_id {
            Some(expected_id) => {
                let claim = decision.delta.claim.as_ref().unwrap();
                assert_eq!(claim.id.as_str(), expected_id, "{}", case.name);
                assert_eq!(
                    Some(claim.target.as_str()),
                    expected_id.strip_prefix("claim/"),
                    "{}",
                    case.name
                );
            }
            None => assert!(decision.delta.claim.is_none(), "{}", case.name),
        }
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
        let pending = decision
            .delta
            .operations
            .iter()
            .find_map(|operation| match operation {
                DeltaOperation::Upsert {
                    record: SocialRecord::PendingRequest(request),
                } => Some(request),
                _ => None,
            });
        match case.expected_status.as_deref() {
            Some(status) => {
                let pending =
                    pending.unwrap_or_else(|| panic!("{}: missing pending record", case.name));
                assert_eq!(pending.body.status.as_str(), status, "{}", case.name);
                assert_eq!(
                    pending.body.expires_at.map(UnixMillis::get),
                    case.expected_expires_at,
                    "{}",
                    case.name
                );
            }
            None => assert!(
                pending.is_none(),
                "{}: unexpected pending record",
                case.name
            ),
        }
        if case.expected_status.as_deref() == Some("accepted") {
            assert!(
                decision.delta.operations.iter().any(|operation| matches!(
                    operation,
                    DeltaOperation::Upsert {
                        record: SocialRecord::OutboundRequest(request)
                    } if request.body.status == crate::social::FriendRequestStatus::Accepted
                )),
                "{}: outbound request was not accepted",
                case.name
            );
        }
    }
}

#[test]
fn authorization_uses_persisted_grants_and_observes_revocation() {
    let service = SocialServiceImpl::default();
    let policy = effective_policy();
    let caller = Caller::new("calendar");
    let now = UnixMillis::new(3).unwrap();
    assert!(!service
        .can_read_write(&caller, Verb::Write, &policy, &snapshot(Vec::new()), now,)
        .unwrap());

    let grant = grant();
    assert!(service
        .can_read_write(
            &caller,
            Verb::Write,
            &policy,
            &snapshot(vec![grant.clone()]),
            now,
        )
        .unwrap());

    let mut revoked = grant;
    revoked.envelope.rev = 1;
    revoked.envelope.updated_at = 2;
    revoked.envelope.deleted_at = Some(2);
    assert!(!service
        .can_read_write(&caller, Verb::Write, &policy, &snapshot(vec![revoked]), now,)
        .unwrap());
}
