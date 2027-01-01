use super::*;
use crate::friend::{FriendDirection, FriendEdge, FriendStatus};
use crate::record::{Envelope, Enveloped};
use crate::social::{decision_ids_for, lock_target_for};
use crate::social::{
    AppGrantBody, DeltaOperation, MemorySocialStore, OutboundRequestBody, Scope, ScopedVerb,
    SocialDelta, SocialRecord,
};

struct TestVerifier {
    evidence: Vec<u8>,
    binding: RelayOriginBinding,
}

impl RelayOriginVerifier for TestVerifier {
    fn verify(&self, evidence: &[u8], binding: &RelayOriginBinding) -> bool {
        self.evidence.as_slice() == evidence && self.binding == *binding
    }
}

fn peer(byte: &str) -> PeerKey {
    PeerKey::parse(&format!("ed25519-v1:{}", byte.repeat(32))).unwrap()
}

fn time(value: i64) -> UnixMillis {
    UnixMillis::new(value).unwrap()
}

fn scope(local: &PeerKey, other: &PeerKey, holder: &PeerKey) -> SocialScope {
    SocialScope {
        local_peer: local.clone(),
        peers: vec![other.clone(), holder.clone()],
        record_kinds: vec![
            SocialRecordKind::SocialPolicy,
            SocialRecordKind::AppGrant,
            SocialRecordKind::FriendEdge,
            SocialRecordKind::PendingRequest,
            SocialRecordKind::OutboundRequest,
        ],
        group_ids: vec![],
    }
}

async fn seed(store: &MemorySocialStore, records: Vec<SocialRecord>) {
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
}

fn grant() -> SocialRecord {
    SocialRecord::AppGrant(
        Enveloped::new(
            Envelope::new("calendar-grant", 1).unwrap(),
            AppGrantBody::new(
                "calendar",
                vec![ScopedVerb::new(
                    Scope::Dataset {
                        name: "friends".into(),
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

fn holder_edge(holder: &PeerKey) -> SocialRecord {
    SocialRecord::FriendEdge(FriendEdge::new(
        "holder",
        Some(holder.clone()),
        None,
        FriendStatus::Accepted,
        FriendDirection::Inbound,
        1,
    ))
}

async fn snapshot(store: &MemorySocialStore, scope: &SocialScope) -> SocialSnapshot {
    let mut tx = store.begin().await.unwrap();
    let snapshot = tx.load(scope).await.unwrap();
    tx.rollback().await;
    snapshot
}

#[tokio::test]
async fn offline_two_owner_relay_and_outcome_require_host_verified_origin() {
    let requester = peer("aa");
    let recipient = peer("bb");
    let holder = peer("cc");
    let requester_store = MemorySocialStore::new(requester.clone()).unwrap();
    let recipient_store = MemorySocialStore::new(recipient.clone()).unwrap();
    let request_id = RequestId::new("offline-request").unwrap();
    let outbound = Enveloped::new(
        Envelope::new(request_id.as_str(), 10).unwrap(),
        OutboundRequestBody::new(
            recipient.clone(),
            time(10),
            Some(time(1000)),
            FriendRequestStatus::Pending,
        ),
    )
    .unwrap();
    seed(
        &requester_store,
        vec![
            grant(),
            holder_edge(&holder),
            SocialRecord::OutboundRequest(outbound),
        ],
    )
    .await;
    seed(&recipient_store, vec![grant(), holder_edge(&holder)]).await;
    let requester_scope = scope(&requester, &recipient, &holder);
    let recipient_scope = scope(&recipient, &requester, &holder);
    let event = RelayEvent::Request(
        serde_json::from_value(serde_json::json!({
            "request_id": request_id.as_str(), "from": requester.canonical_text().unwrap(),
            "introduction": {"name": "requester"}, "sent_at": 10, "expires_at": 1000,
            "relayed_by": holder.canonical_text().unwrap(), "source": "relayed"
        }))
        .unwrap(),
    );
    let verifier = TestVerifier {
        evidence: b"request-proof".to_vec(),
        binding: RelayOriginBinding {
            immediate_sender: holder.clone(),
            target: recipient.clone(),
            event: event.clone(),
        },
    };
    let engine = SocialRelayEngine::new(&recipient_store, Some(&verifier));
    let caller = Caller::new("calendar");
    let request_ids = decision_ids_for(
        "delivery",
        "incoming_friend_request",
        &requester,
        request_id.as_str(),
        None,
    )
    .unwrap();
    let delivery = RelayDelivery::new(recipient.clone(), b"request-proof");
    assert!(matches!(
        SocialRelayEngine::new(&recipient_store, None)
            .deliver(
                &caller,
                &recipient_scope,
                &holder,
                &delivery,
                &event,
                time(20),
                &request_ids,
            )
            .await,
        Err(SocialError::OriginProof(OriginProofError::Invalid))
    ));
    assert!(matches!(
        engine
            .deliver(
                &caller,
                &recipient_scope,
                &holder,
                &RelayDelivery::new(recipient.clone(), b""),
                &event,
                time(20),
                &request_ids,
            )
            .await,
        Err(SocialError::OriginProof(OriginProofError::Missing))
    ));
    assert!(engine
        .deliver(
            &Caller::new("untrusted"),
            &recipient_scope,
            &holder,
            &delivery,
            &event,
            time(20),
            &request_ids,
        )
        .await
        .is_err());
    assert!(engine
        .deliver(
            &caller,
            &recipient_scope,
            &requester,
            &delivery,
            &event,
            time(20),
            &request_ids,
        )
        .await
        .is_err());
    assert!(engine
        .deliver(
            &caller,
            &recipient_scope,
            &holder,
            &RelayDelivery::new(requester.clone(), b"request-proof"),
            &event,
            time(20),
            &request_ids,
        )
        .await
        .is_err());
    assert!(matches!(
        engine
            .deliver(
                &caller,
                &recipient_scope,
                &holder,
                &RelayDelivery::new(recipient.clone(), b"bad"),
                &event,
                time(20),
                &request_ids,
            )
            .await,
        Err(SocialError::OriginProof(OriginProofError::Invalid))
    ));
    let stranger = peer("dd");
    let stranger_scope = scope(&recipient, &requester, &stranger);
    let mut stranger_event = match event.clone() {
        RelayEvent::Request(value) => value,
        _ => unreachable!(),
    };
    stranger_event.relayed_by = Some(stranger.clone());
    let stranger_event = RelayEvent::Request(stranger_event);
    let stranger_verifier = TestVerifier {
        evidence: b"request-proof".to_vec(),
        binding: RelayOriginBinding::new(
            stranger.clone(),
            recipient.clone(),
            stranger_event.clone(),
        ),
    };
    assert!(
        SocialRelayEngine::new(&recipient_store, Some(&stranger_verifier))
            .deliver(
                &caller,
                &stranger_scope,
                &stranger,
                &delivery,
                &stranger_event,
                time(20),
                &request_ids,
            )
            .await
            .is_err()
    );

    let first = engine
        .deliver(
            &caller,
            &recipient_scope,
            &holder,
            &delivery,
            &event,
            time(20),
            &request_ids,
        )
        .await
        .unwrap();
    let claim = first.decision.delta.claim.as_ref().unwrap();
    assert_eq!(claim.id.as_str(), format!("claim/{}", claim.target));
    assert_eq!(
        claim.target,
        lock_target_for(&requester, request_id.as_str(), "incoming_friend_request").unwrap()
    );
    assert_eq!(claim.decision, "pending");
    assert_eq!(
        engine
            .deliver(
                &caller,
                &recipient_scope,
                &holder,
                &delivery,
                &event,
                time(20),
                &request_ids,
            )
            .await
            .unwrap(),
        first
    );
    let (resolved, outcome) = engine
        .resolve_request(
            &caller,
            &recipient_scope,
            &requester,
            &request_id,
            FriendOutcome::Accepted,
            time(30),
            &decision_ids_for(
                "resolve",
                "resolve_request",
                &requester,
                request_id.as_str(),
                None,
            )
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        resolved.decision.delta.claim.as_ref().unwrap().decision,
        "accepted"
    );
    assert_eq!(outcome.from, recipient);
    assert_eq!(outcome.resolved_by, recipient);
    assert_eq!(outcome.request_deadline, Some(time(1000)));
    assert_eq!(
        snapshot(&requester_store, &requester_scope)
            .await
            .outbound_requests[0]
            .body
            .status,
        FriendRequestStatus::Pending
    );
    assert_eq!(
        snapshot(&recipient_store, &recipient_scope)
            .await
            .pending_requests[0]
            .body
            .status,
        FriendRequestStatus::Accepted
    );

    let outcome_event = RelayEvent::Outcome(outcome);
    let outcome_verifier = TestVerifier {
        evidence: b"outcome-proof".to_vec(),
        binding: RelayOriginBinding {
            immediate_sender: holder.clone(),
            target: requester.clone(),
            event: outcome_event.clone(),
        },
    };
    let sender_engine = SocialRelayEngine::new(&requester_store, Some(&outcome_verifier));
    let outcome_delivery = RelayDelivery::new(requester.clone(), b"outcome-proof");
    let outcome_ids = decision_ids_for(
        "outcome",
        "friend_request_outcome",
        &recipient,
        request_id.as_str(),
        None,
    )
    .unwrap();
    assert!(SocialRelayEngine::new(&requester_store, None)
        .deliver(
            &caller,
            &requester_scope,
            &holder,
            &outcome_delivery,
            &outcome_event,
            time(40),
            &outcome_ids,
        )
        .await
        .is_err());
    assert!(sender_engine
        .deliver(
            &caller,
            &requester_scope,
            &holder,
            &RelayDelivery::new(recipient.clone(), b"outcome-proof"),
            &outcome_event,
            time(40),
            &outcome_ids,
        )
        .await
        .is_err());
    assert!(sender_engine
        .deliver(
            &caller,
            &requester_scope,
            &holder,
            &RelayDelivery::new(requester.clone(), b"bad"),
            &outcome_event,
            time(40),
            &outcome_ids,
        )
        .await
        .is_err());
    assert!(sender_engine
        .deliver(
            &Caller::new("untrusted"),
            &requester_scope,
            &holder,
            &outcome_delivery,
            &outcome_event,
            time(40),
            &outcome_ids,
        )
        .await
        .is_err());
    assert!(sender_engine
        .deliver(
            &caller,
            &requester_scope,
            &recipient,
            &outcome_delivery,
            &outcome_event,
            time(40),
            &outcome_ids,
        )
        .await
        .is_err());
    let mut wrong_deadline = match outcome_event.clone() {
        RelayEvent::Outcome(value) => value,
        _ => unreachable!(),
    };
    wrong_deadline.request_deadline = Some(time(999));
    let wrong_deadline_event = RelayEvent::Outcome(wrong_deadline);
    let deadline_verifier = TestVerifier {
        evidence: b"outcome-proof".to_vec(),
        binding: RelayOriginBinding {
            immediate_sender: holder.clone(),
            target: requester.clone(),
            event: wrong_deadline_event.clone(),
        },
    };
    assert!(
        SocialRelayEngine::new(&requester_store, Some(&deadline_verifier))
            .deliver(
                &caller,
                &requester_scope,
                &holder,
                &outcome_delivery,
                &wrong_deadline_event,
                time(40),
                &outcome_ids,
            )
            .await
            .is_err()
    );
    let mut forged = match outcome_event.clone() {
        RelayEvent::Outcome(value) => value,
        _ => unreachable!(),
    };
    forged.resolved_by = holder.clone();
    assert!(sender_engine
        .deliver(
            &caller,
            &requester_scope,
            &holder,
            &outcome_delivery,
            &RelayEvent::Outcome(forged),
            time(40),
            &outcome_ids,
        )
        .await
        .is_err());
    let delivered = sender_engine
        .deliver(
            &caller,
            &requester_scope,
            &holder,
            &outcome_delivery,
            &outcome_event,
            time(40),
            &outcome_ids,
        )
        .await
        .unwrap();
    assert_eq!(
        delivered.decision.delta.claim.as_ref().unwrap().decision,
        "accepted"
    );
    assert_eq!(
        sender_engine
            .deliver(
                &caller,
                &requester_scope,
                &holder,
                &outcome_delivery,
                &outcome_event,
                time(40),
                &outcome_ids,
            )
            .await
            .unwrap(),
        delivered
    );
    assert_eq!(
        snapshot(&requester_store, &requester_scope)
            .await
            .outbound_requests[0]
            .body
            .status,
        FriendRequestStatus::Accepted
    );
}
