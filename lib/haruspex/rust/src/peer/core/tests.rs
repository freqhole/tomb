use serde::Deserialize;
use serde_json::{json, Value};

use crate::{
    friend::{FriendDirection, FriendEdge, FriendStatus},
    inbox::AppRelay,
    protocol::{BrowseCapability, Capabilities, CoreMessage},
    record::{Envelope, Enveloped},
    social::{
        claim_id_for_target, lock_target_for, AppGrantBody, Decision, DecisionClaimState,
        DeltaOperation, FriendRequestStatus, OutboundRequestBody, PresenceAudience, Reachability,
        RecordId, RequestMode, Scope, ScopedVerb, SocialDelta, SocialPolicy, SocialRecord,
        UnixMillis, Verb,
    },
    testing::peer::{LoopbackNetwork, ManualClock, SeqIds},
    version::{parse_agent, parse_policy},
};

use super::*;

#[derive(Deserialize)]
struct Fixture {
    cases: Vec<Case>,
    outcome_cases: Vec<Case>,
}

#[derive(Deserialize)]
struct Case {
    name: String,
    source: Option<String>,
    request_id: String,
    request_mode: Option<RequestMode>,
    outcome: Option<String>,
    outbound_pending: bool,
    outbound_expires_at: Option<UnixMillis>,
    event_deadline: Option<UnixMillis>,
    blocked: bool,
    now: UnixMillis,
    sent_at: Option<UnixMillis>,
    expires_at: Option<UnixMillis>,
    ttl_days: Option<u32>,
    expected_claim: Option<String>,
    expected_status: Option<String>,
    expected_expires_at: Option<UnixMillis>,
    expected_outbound_status: Option<String>,
}

fn options(
    store: Arc<dyn SocialStore>,
    network: &LoopbackNetwork,
    signer: Arc<Ed25519Signer>,
    clock: ManualClock,
) -> PeerOptions {
    PeerOptions::new(
        SenderProfile {
            name: "peer".into(),
            bio: None,
            avatar: None,
            accent: None,
        },
        store,
        Arc::new(network.transport_for(signer.key().clone())),
        signer,
        Arc::new(clock),
        Arc::new(SeqIds::new("test")),
    )
}

#[tokio::test(start_paused = true)]
async fn inbound_silence_limit_resets_when_a_frame_arrives() {
    use std::{
        future::pending,
        sync::atomic::{AtomicBool, Ordering},
        time::Duration,
    };

    #[derive(Default)]
    struct LateFrame(AtomicBool, AtomicBool);

    #[async_trait::async_trait]
    impl super::super::Stream for LateFrame {
        async fn send(&self, _: Vec<u8>) -> std::io::Result<()> {
            unreachable!()
        }
        async fn next_frame(&self) -> std::io::Result<Option<Vec<u8>>> {
            if self.0.swap(true, Ordering::Relaxed) {
                pending().await
            } else {
                tokio::time::sleep(Duration::from_secs(179)).await;
                Ok(Some(b"{".to_vec()))
            }
        }
        fn close(&self) {
            self.1.store(true, Ordering::Relaxed);
        }
    }

    let signer = Arc::new(Ed25519Signer::from_seed(&[6; 32]));
    let peer = PeerCore::open(options(
        Arc::new(crate::social::MemorySocialStore::new(signer.key().clone()).unwrap()),
        &LoopbackNetwork::default(),
        signer,
        ManualClock::default(),
    ))
    .unwrap();
    let device = Ed25519Signer::from_seed(&[7; 32]);
    let stream = LateFrame::default();
    let start = tokio::time::Instant::now();
    peer.inner.inbound(device.key(), &stream).await;
    assert_eq!(start.elapsed(), Duration::from_secs(359));
    assert!(stream.1.load(Ordering::Relaxed));
}

#[tokio::test]
async fn relay_use_concurrent_choices_are_preserved() {
    let network = LoopbackNetwork::default();
    let signer = Arc::new(Ed25519Signer::from_seed(&[6; 32]));
    let peer = PeerCore::open(options(
        Arc::new(crate::social::MemorySocialStore::new(signer.key().clone()).unwrap()),
        &network,
        signer,
        ManualClock::default(),
    ))
    .unwrap();
    for app in ["garden", "orchard"] {
        peer.apps()
            .register(AppRegistration::new(app, app))
            .await
            .unwrap();
    }
    let apps = peer.apps();
    let (garden, orchard) = tokio::join!(
        apps.set_relay_use("garden", RelayUse::Off),
        apps.set_relay_use("orchard", RelayUse::Off),
    );
    garden.unwrap();
    orchard.unwrap();
    let choices = peer.settings_get().await.unwrap().relay_use;
    assert_eq!(choices.get("garden"), Some(&RelayUse::Off));
    assert_eq!(choices.get("orchard"), Some(&RelayUse::Off));
}

#[tokio::test]
async fn hosted_relay_apps_must_fit_the_wire_limits() {
    let network = LoopbackNetwork::default();
    let local = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    for apps in [
        vec![String::new()],
        vec!["x".repeat(65)],
        vec!["a".into(); 65],
    ] {
        let mut peer_options = options(
            Arc::new(crate::social::MemorySocialStore::new(local.key().clone()).unwrap()),
            &network,
            local.clone(),
            ManualClock::default(),
        );
        let mut relay = PeerRelayOptions::new(Arc::new(crate::relay::MemoryRelayStore::default()));
        relay.hosted_apps = Some(apps);
        peer_options.relay = Some(relay);
        assert!(matches!(
            PeerCore::open(peer_options),
            Err(PeerError::Invalid("invalid hosted relay apps"))
        ));
    }
}

#[tokio::test]
async fn app_relay_refresh_tracks_authoritative_provider_changes_only() {
    let network = LoopbackNetwork::default();
    let host = Arc::new(Ed25519Signer::from_seed(&[3; 32]));
    let provider = Arc::new(Ed25519Signer::from_seed(&[5; 32]));
    let client = Arc::new(Ed25519Signer::from_seed(&[4; 32]));
    let clock = ManualClock::new(UnixMillis::new(10).unwrap());
    let mut host_options = options(
        Arc::new(crate::social::MemorySocialStore::new(host.key().clone()).unwrap()),
        &network,
        host.clone(),
        clock.clone(),
    );
    let mut relay = PeerRelayOptions::new(Arc::new(crate::relay::MemoryRelayStore::default()));
    relay.hosted_apps = Some(Vec::new());
    host_options.relay = Some(relay);
    let _host_peer = PeerCore::open(host_options).unwrap();
    let client_peer = PeerCore::open(options(
        Arc::new(crate::social::MemorySocialStore::new(client.key().clone()).unwrap()),
        &network,
        client.clone(),
        clock,
    ))
    .unwrap();
    client_peer
        .apps()
        .register(AppRegistration {
            id: "garden".into(),
            name: "Garden".into(),
            description: Some("shared notes".into()),
            icon: None,
            visibility: None,
            relay: Some(AppRelay::new(host.key().clone())),
            relay_use: crate::peer::RelayUse::Use,
        })
        .await
        .unwrap();

    network.set_online(host.key(), false);
    super::relay::refresh_apps_for_relay(&client_peer.inner, host.key())
        .await
        .unwrap();
    let mut app = client_peer.apps().list().await.unwrap().remove(0);
    assert!(!app.relay.as_ref().unwrap().provides);
    assert!(app.relay.as_ref().unwrap().checked_at.is_none());

    network.set_online(host.key(), true);
    super::relay::refresh_apps_for_relay(&client_peer.inner, host.key())
        .await
        .unwrap();
    app = client_peer.apps().list().await.unwrap().remove(0);
    assert!(!app.relay.as_ref().unwrap().provides);
    assert_eq!(app.relay.as_ref().unwrap().checked_at.unwrap().get(), 10);
    assert_eq!(app.description.as_deref(), Some("shared notes"));

    let mut provider_options = options(
        Arc::new(crate::social::MemorySocialStore::new(provider.key().clone()).unwrap()),
        &network,
        provider.clone(),
        ManualClock::new(UnixMillis::new(10).unwrap()),
    );
    let mut provider_relay =
        PeerRelayOptions::new(Arc::new(crate::relay::MemoryRelayStore::default()));
    provider_relay.hosted_apps = Some(vec!["garden".into()]);
    provider_options.relay = Some(provider_relay);
    let _provider_peer = PeerCore::open(provider_options).unwrap();
    super::relay::refresh_app_provider(&client_peer.inner, "garden", provider.key())
        .await
        .unwrap();
    app = client_peer.apps().list().await.unwrap().remove(0);
    assert!(app.relay.as_ref().unwrap().provides);
    assert_eq!(app.relay.as_ref().unwrap().checked_at.unwrap().get(), 10);
    assert_eq!(app.relay.as_ref().unwrap().key, *provider.key());
}

fn upsert(record: SocialRecord) -> DeltaOperation {
    DeltaOperation::Upsert { record }
}

async fn seed(store: &dyn SocialStore, case: &Case, remote: &PeerKey) {
    let grant = Enveloped::new(
        Envelope::new("grant", 1).unwrap(),
        AppGrantBody::new(
            PEER_CORE_APP,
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
    .unwrap();
    let mut policy = SocialPolicy::default();
    policy.relay.ttl_days = case.ttl_days.unwrap_or(1);
    policy.request_mode = case.request_mode.unwrap_or(RequestMode::Everyone);
    let mut operations = vec![
        upsert(SocialRecord::AppGrant(grant)),
        upsert(SocialRecord::SocialPolicy(policy)),
    ];
    if case.blocked {
        operations.push(upsert(SocialRecord::FriendEdge(FriendEdge::new(
            "blocked",
            Some(remote.clone()),
            None,
            FriendStatus::Blocked,
            FriendDirection::Inbound,
            1,
        ))));
    }
    if case.outbound_pending {
        let id = if case.outcome.is_some() {
            case.request_id.clone()
        } else {
            format!("outbound-{}", case.request_id)
        };
        operations.push(upsert(SocialRecord::OutboundRequest(
            Enveloped::new(
                Envelope::new(id, 1).unwrap(),
                OutboundRequestBody::new(
                    remote.clone(),
                    UnixMillis::new(1).unwrap(),
                    case.outbound_expires_at,
                    FriendRequestStatus::Pending,
                ),
            )
            .unwrap(),
        )));
    }
    let mut tx = store.begin().await.unwrap();
    tx.apply(SocialDelta {
        operations,
        ..SocialDelta::default()
    })
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

fn fixture_body(case: &Case, remote: &PeerKey) -> (&'static str, Value) {
    let mut body = json!({ "fromNodeId": remote, "requestId": case.request_id, "v": 1 });
    let kind = if let Some(outcome) = case.outcome.as_deref() {
        body["type"] = json!(if outcome == "accepted" {
            "friend-accept"
        } else {
            "friend-reject"
        });
        body["resolvedAt"] = json!(case.now);
        body["requestDeadline"] = json!(case.event_deadline);
        "friend_request_outcome"
    } else {
        body["type"] = json!("friend-request");
        body["sentAt"] = json!(case.sent_at);
        body["expiresAt"] = json!(case.expires_at);
        body["message"] = json!("hello");
        "incoming_friend_request"
    };
    if body["type"] != "friend-reject" {
        body["fromUsername"] = json!("peer");
    }
    (kind, body)
}

#[tokio::test]
async fn signed_direct_frames_match_shared_request_decisions() {
    let fixture: Fixture = serde_json::from_str(include_str!(
        "../../../fixtures/social/request-transitions.json"
    ))
    .unwrap();
    let cases = fixture
        .cases
        .into_iter()
        .filter(|case| case.source.as_deref() == Some("direct"))
        .chain(fixture.outcome_cases);
    let local = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let remote = Arc::new(Ed25519Signer::from_seed(&[2; 32]));
    for case in cases {
        let network = LoopbackNetwork::default();
        let clock = ManualClock::new(case.now);
        let store = Arc::new(crate::social::MemorySocialStore::new(local.key().clone()).unwrap());
        seed(store.as_ref(), &case, remote.key()).await;
        let sender = PeerCore::open(options(
            Arc::new(crate::social::MemorySocialStore::new(remote.key().clone()).unwrap()),
            &network,
            remote.clone(),
            clock.clone(),
        ))
        .unwrap();
        let receiver =
            PeerCore::open(options(store.clone(), &network, local.clone(), clock)).unwrap();
        let (kind, body) = fixture_body(&case, remote.key());
        sender
            .inner
            .send(local.key(), body.clone())
            .await
            .unwrap_or_else(|error| panic!("{}: {error}", case.name));
        network.settle().await.unwrap();
        let target = lock_target_for(remote.key(), &case.request_id, kind).unwrap();
        let id = RecordId::new(claim_id_for_target(&target)).unwrap();
        let mut tx = store.begin().await.unwrap();
        let decision: Option<Decision> =
            tx.load_claim(&id).await.unwrap().map(|state| match state {
                DecisionClaimState::Finalized { result } => result.decision,
                _ => panic!("{}: claim not finalized", case.name),
            });
        assert_eq!(
            decision
                .as_ref()
                .and_then(|d| d.delta.claim.as_ref())
                .map(|claim| claim.decision.as_str()),
            case.expected_claim
                .as_deref()
                .filter(|claim| !claim.starts_with("drop_")),
            "{}",
            case.name,
        );
        let snapshot = tx
            .load(&receiver.inner.scope([remote.key()]))
            .await
            .unwrap();
        tx.rollback().await;
        assert_eq!(
            snapshot
                .pending_requests
                .first()
                .map(|record| record.body.status.as_str()),
            case.expected_status.as_deref(),
            "{}",
            case.name
        );
        assert_eq!(
            snapshot
                .pending_requests
                .first()
                .and_then(|record| record.body.expires_at),
            case.expected_expires_at,
            "{}",
            case.name
        );
        if let Some(expected) = case.expected_outbound_status.as_deref() {
            assert_eq!(
                snapshot.outbound_requests[0].body.status.as_str(),
                expected,
                "{}",
                case.name
            );
        }
        if kind == "incoming_friend_request" && case.expected_status.as_deref() == Some("accepted")
        {
            let before = network.dial_count(local.key(), remote.key());
            let stream = network
                .transport_for(remote.key().clone())
                .dial(local.key())
                .await
                .unwrap();
            stream
                .send(serde_json::to_vec(&body).unwrap())
                .await
                .unwrap();
            stream.close();
            network.settle().await.unwrap();
            assert_eq!(
                network.dial_count(local.key(), remote.key()),
                before,
                "unsigned duplicate must not get a reply"
            );
            assert_eq!(
                receiver
                    .snapshot()
                    .await
                    .unwrap()
                    .findings
                    .iter()
                    .rfind(|finding| finding.code != "reachability_dropped")
                    .unwrap()
                    .code,
                "friend_request_without_proof"
            );
        }
    }
}

#[tokio::test]
async fn pending_request_cap_tombstones_the_oldest_request() {
    let local = Arc::new(Ed25519Signer::from_seed(&[31; 32]));
    let remote = Arc::new(Ed25519Signer::from_seed(&[32; 32]));
    let network = LoopbackNetwork::default();
    let clock = ManualClock::new(UnixMillis::new(100).unwrap());
    let store = Arc::new(crate::social::MemorySocialStore::new(local.key().clone()).unwrap());
    let case = Case {
        name: "pending cap".into(),
        source: None,
        request_id: "seed".into(),
        request_mode: Some(RequestMode::Everyone),
        outcome: None,
        outbound_pending: false,
        outbound_expires_at: None,
        event_deadline: None,
        blocked: false,
        now: UnixMillis::new(100).unwrap(),
        sent_at: Some(UnixMillis::new(1).unwrap()),
        expires_at: None,
        ttl_days: Some(1),
        expected_claim: None,
        expected_status: None,
        expected_expires_at: None,
        expected_outbound_status: None,
    };
    seed(store.as_ref(), &case, remote.key()).await;
    let receiver = PeerCore::open(options(store, &network, local.clone(), clock.clone())).unwrap();
    let sender = PeerCore::open(options(
        Arc::new(crate::social::MemorySocialStore::new(remote.key().clone()).unwrap()),
        &network,
        remote.clone(),
        clock.clone(),
    ))
    .unwrap();

    for index in 0..=100 {
        // each request first spends a frame on a hello the receiver drops.
        if index > 0 && index % 10 == 0 {
            clock.advance(60_001).unwrap();
        }
        sender
            .inner
            .send(
                local.key(),
                json!({
                    "type": "friend-request",
                    "fromNodeId": remote.key(),
                    "fromUsername": "peer",
                    "requestId": format!("request-{index:03}"),
                    "sentAt": 1,
                    "expiresAt": null,
                    "message": "hello",
                    "v": 1,
                }),
            )
            .await
            .unwrap();
        network.settle().await.unwrap();
    }

    let snapshot = receiver.snapshot().await.unwrap();
    let live = snapshot
        .social
        .pending_requests
        .iter()
        .filter(|request| {
            request.envelope.deleted_at.is_none()
                && request.body.status == FriendRequestStatus::Pending
        })
        .collect::<Vec<_>>();
    assert_eq!(live.len(), 100);
    assert!(snapshot
        .social
        .pending_requests
        .iter()
        .any(
            |request| request.envelope.id == "request-000" && request.envelope.deleted_at.is_some()
        ));
    assert!(live
        .iter()
        .any(|request| request.envelope.id == "request-100"));
    assert_eq!(
        snapshot
            .findings
            .iter()
            .filter(|finding| finding.code == "pending_requests_full")
            .count(),
        1
    );
}

#[tokio::test]
async fn request_locks_override_without_replacing_the_stored_answer() {
    let local = Arc::new(Ed25519Signer::from_seed(&[33; 32]));
    let store = Arc::new(crate::social::MemorySocialStore::new(local.key().clone()).unwrap());
    let clock = ManualClock::new(UnixMillis::new(100).unwrap());
    let mut tx = store.begin().await.unwrap();
    settings::put_values(
        tx.as_mut(),
        clock.now(),
        json!({ "requests": "allowed" })
            .as_object()
            .unwrap()
            .clone(),
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();

    let network = LoopbackNetwork::default();
    let mut locked = options(store.clone(), &network, local.clone(), clock.clone());
    locked.setting_locks.requests = Some(SettingLock {
        value: settings::RequestsAnswer::NotAllowed,
        reason: "a school account".into(),
    });
    let peer = PeerCore::open(locked).unwrap();
    assert_eq!(
        peer.snapshot().await.unwrap().settings.requests,
        settings::RequestsAnswer::NotAllowed
    );
    peer.shutdown().await.unwrap();

    let unlocked = PeerCore::open(options(store, &network, local, clock)).unwrap();
    assert_eq!(
        unlocked.snapshot().await.unwrap().settings.requests,
        settings::RequestsAnswer::Allowed
    );
    unlocked.shutdown().await.unwrap();
}

#[tokio::test]
async fn hello_gets_a_reply_on_the_same_stream() {
    let network = LoopbackNetwork::default();
    let local = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let remote = Ed25519Signer::from_seed(&[2; 32]);
    let mut peer_options = options(
        Arc::new(crate::social::MemorySocialStore::new(local.key().clone()).unwrap()),
        &network,
        local.clone(),
        ManualClock::default(),
    );
    peer_options.reachability = Reachability::Open;
    let peer = PeerCore::open(peer_options).unwrap();
    let stream = network
        .transport_for(remote.key().clone())
        .dial(local.key())
        .await
        .unwrap();
    stream
        .send(
            frame::encode(&json!({
                "type": "hello",
                "v": 1,
                "nodeId": remote.key(),
                "avatarBlobId": 123,
                "capabilities": {
                    "browse": "knock", "features": { "profile-avatar": 1 },
                    "profileRevision": "a".repeat(64),
                },
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(1), stream.next_frame())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let frame::WireMessage::Core(reply) = frame::decode_wire(&reply).unwrap() else {
        panic!("expected a core reply");
    };
    let CoreMessage::HelloOk {
        node_id,
        username,
        capabilities,
        ..
    } = *reply
    else {
        panic!("expected hello-ok");
    };
    assert_eq!(node_id, local.key().canonical_text().unwrap());
    assert_eq!(username, None);
    assert_eq!(capabilities.profile_revision, None);
    stream.close();
    network.settle().await.unwrap();
    assert_eq!(network.dial_count(local.key(), remote.key()), 0);
    assert!(peer
        .snapshot()
        .await
        .unwrap()
        .findings
        .iter()
        .any(|finding| finding.code == "avatar_invalid"));
}

#[tokio::test]
async fn retired_release_gets_hello_and_then_update_required() {
    let network = LoopbackNetwork::default();
    let local = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let remote = Ed25519Signer::from_seed(&[2; 32]);
    let mut peer_options = options(
        Arc::new(crate::social::MemorySocialStore::new(local.key().clone()).unwrap()),
        &network,
        local.clone(),
        ManualClock::default(),
    );
    peer_options.reachability = Reachability::Open;
    let agent = parse_agent(&json!({"name": "skein", "version": "1.3.0"})).unwrap();
    peer_options.agent = Some(agent.clone());
    peer_options.version_policy = Some(
        parse_policy(&json!({
            "onUnknown": "allow",
            "rules": [{"agent": "skein", "min": "1.0.0"}],
        }))
        .unwrap(),
    );
    let peer = PeerCore::open(peer_options).unwrap();
    let stream = network
        .transport_for(remote.key().clone())
        .dial(local.key())
        .await
        .unwrap();
    let request = CoreMessage::ProfileRequest { v: 1 };
    let hello = CoreMessage::Hello {
        v: 1,
        node_id: remote.key().canonical_text().unwrap(),
        username: None,
        avatar_blob_id: None,
        capabilities: Capabilities::new(BrowseCapability::Knock)
            .with_agent(parse_agent(&json!({"name": "skein", "version": "0.9.0"})).unwrap()),
    };
    for (message, kind) in [
        (&request, "profile-response"),
        (&hello, "hello-ok"),
        (&request, "error"),
    ] {
        stream.send(frame::encode(message).unwrap()).await.unwrap();
        let bytes = tokio::time::timeout(std::time::Duration::from_secs(1), stream.next_frame())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let frame::WireMessage::Core(reply) = frame::decode_wire(&bytes).unwrap() else {
            panic!("expected a core reply");
        };
        assert_eq!(reply.message_type(), kind);
        match *reply {
            CoreMessage::HelloOk { capabilities, .. } => {
                assert_eq!(capabilities.agent, Some(agent.clone()))
            }
            CoreMessage::Error { code, message, .. } => {
                assert_eq!(code, "update_required");
                assert_eq!(message, "1.0.0");
            }
            _ => {}
        }
    }
    stream.close();
    network.settle().await.unwrap();
    let snapshot = peer.snapshot().await.unwrap();
    assert!(snapshot
        .findings
        .iter()
        .any(|finding| finding.code == "version_refused"));
    let notifications = peer.notifications().list(None).await.unwrap();
    assert_eq!(notifications.len(), 1);
    assert_eq!(
        notifications[0].urgency,
        crate::peer::NotificationUrgency::Alert
    );
    assert_eq!(notifications[0].body.key, "policy-update-required-detail");
    assert_eq!(notifications[0].body.values["version"], "1.0.0");
}

#[tokio::test]
async fn catchup_retries_once_and_preserves_the_introduction() {
    let fixture: Fixture = serde_json::from_str(include_str!(
        "../../../fixtures/social/request-transitions.json"
    ))
    .unwrap();
    let case = &fixture.cases[1];
    let network = LoopbackNetwork::default();
    let clock = ManualClock::new(case.now);
    let local = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let remote = Arc::new(Ed25519Signer::from_seed(&[2; 32]));
    let local_store = Arc::new(crate::social::MemorySocialStore::new(local.key().clone()).unwrap());
    let remote_store =
        Arc::new(crate::social::MemorySocialStore::new(remote.key().clone()).unwrap());
    seed(local_store.as_ref(), case, remote.key()).await;
    seed(remote_store.as_ref(), case, local.key()).await;
    let sender =
        PeerCore::open(options(local_store, &network, local.clone(), clock.clone())).unwrap();
    let introduction = "𝄞\"\\\n".repeat(249) + "𝄞\"\\𝄞";
    assert!(sender
        .add_friend(remote.key().clone(), Some(introduction.clone() + "x"))
        .await
        .is_err());
    sender
        .add_friend(remote.key().clone(), Some(introduction.clone()))
        .await
        .unwrap();
    assert_eq!(network.dial_count(local.key(), remote.key()), 1);

    let (_, unsigned) = fixture_body(case, remote.key());
    let mut invalid = unsigned.clone();
    invalid["signature"] = json!(remote.sign(b"not the request"));
    let stream = network
        .transport_for(remote.key().clone())
        .dial(local.key())
        .await
        .unwrap();
    for frame in [unsigned, invalid] {
        stream.send(frame::encode(&frame).unwrap()).await.unwrap();
    }
    stream.close();
    network.settle().await.unwrap();
    assert_eq!(
        network.dial_count(local.key(), remote.key()),
        1,
        "invalid frames must not flush the outbox"
    );
    let rejected = sender.snapshot().await.unwrap();
    assert!(rejected.social.pending_requests.is_empty());
    assert_eq!(
        rejected
            .findings
            .iter()
            .map(|finding| finding.code)
            .collect::<Vec<_>>(),
        [
            "send_failed",
            "friend_request_without_proof",
            "friend_proof_invalid"
        ]
    );

    clock.advance(600_000).unwrap();
    sender.idle().await.unwrap();
    assert_eq!(network.dial_count(local.key(), remote.key()), 2);

    let mut receiver_options = options(remote_store, &network, remote.clone(), clock.clone());
    receiver_options.reachability = Reachability::Open;
    let receiver = PeerCore::open(receiver_options).unwrap();
    clock.advance(300_000).unwrap();
    sender.idle().await.unwrap();
    network.settle().await.unwrap();
    let snapshot = receiver.snapshot().await.unwrap().social;
    assert_eq!(
        snapshot.pending_requests[0].body.message.as_deref(),
        Some(introduction.as_str())
    );
    let page = sender.outbox().list(Default::default()).await.unwrap();
    assert_eq!(page.items[0].status, crate::peer::OutboxStatus::Waiting);
    assert_eq!(
        page.items[0].last_error.as_deref(),
        Some("awaiting_outcome")
    );

    clock.advance(86_400_000).unwrap();
    sender.idle().await.unwrap();
    receiver.idle().await.unwrap();
    assert_eq!(network.dial_count(local.key(), remote.key()), 3);
    assert!(sender.snapshot().await.unwrap().social.outbound_requests[0]
        .envelope
        .deleted_at
        .is_some());
}

#[tokio::test]
async fn outbox_retries_on_schedule_while_another_send_is_stalled() {
    use std::{future::pending, time::Duration};
    use tokio::{sync::Notify, time::timeout};

    struct Delivery(Arc<Notify>);
    #[async_trait::async_trait]
    impl OutboxKind for Delivery {
        fn schedule(&self) -> Option<RetrySchedule> {
            Some(RetrySchedule {
                steps: vec![2_000],
                phases: Vec::new(),
                then: 86_400_000,
            })
        }

        async fn send(&self, item: &OutboxItem) -> OutboxDelivery {
            match (item.attempts, item.id.as_str()) {
                (1, _) => OutboxDelivery::Retry("offline".into()),
                (_, "slow") => {
                    self.0.notify_one();
                    pending().await
                }
                _ => OutboxDelivery::Accepted,
            }
        }
    }

    let network = LoopbackNetwork::default();
    let local = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let store = Arc::new(crate::social::MemorySocialStore::new(local.key().clone()).unwrap());
    let clock = ManualClock::default();
    let target = Ed25519Signer::from_seed(&[2; 32]).key().clone();
    let core = PeerCore::open(options(store, &network, local, clock.clone())).unwrap();
    core.idle().await.unwrap();

    let stalled = Arc::new(Notify::new());
    core.register_outbox_kind("test", Arc::new(Delivery(stalled.clone())))
        .unwrap();
    core.idle().await.unwrap();
    let outbox = core.outbox();
    let delivered = Arc::new(Notify::new());
    let on_delivered = delivered.clone();
    let _subscription = outbox.subscribe(Arc::new(move |event| {
        if event.item.id == "fast" && event.item.status == OutboxStatus::Delivered {
            on_delivered.notify_one();
        }
    }));
    for id in ["slow", "fast"] {
        let item = outbox
            .enqueue(OutboxDraft {
                id: id.into(),
                kind: "test".into(),
                target: target.clone(),
                payload_ref: id.into(),
                expires_at: None,
            })
            .await
            .unwrap();
        assert_eq!(item.status, OutboxStatus::Waiting);
        clock.advance(1_000).unwrap();
    }

    timeout(Duration::from_secs(2), stalled.notified())
        .await
        .expect("slow retry did not start");
    clock.advance(1_000).unwrap();
    timeout(Duration::from_secs(2), delivered.notified())
        .await
        .expect("fast retry did not finish while the slow retry was stalled");
    let page = outbox.list(Default::default()).await.unwrap();
    assert_eq!(page.items[0].status, OutboxStatus::Delivered);
    assert_eq!(page.items[0].attempts, 2);
    assert_eq!(page.items[1].status, OutboxStatus::Waiting);
    assert_eq!(page.items[1].attempts, 2);
    core.shutdown().await.unwrap();
}

#[tokio::test]
async fn peer_settings_survive_restart() {
    let network = LoopbackNetwork::default();
    let local = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let store = Arc::new(crate::social::MemorySocialStore::new(local.key().clone()).unwrap());
    let clock = ManualClock::default();
    let core = PeerCore::open(options(
        store.clone(),
        &network,
        local.clone(),
        clock.clone(),
    ))
    .unwrap();
    core.set_reachability(Reachability::Nobody).await.unwrap();
    core.set_presence_audience(PresenceAudience::Nobody)
        .await
        .unwrap();
    drop(core);

    let reopened = PeerCore::open(options(store, &network, local, clock)).unwrap();
    let snapshot = reopened.snapshot().await.unwrap();
    assert!(matches!(snapshot.reachability, Reachability::Nobody));
    assert!(matches!(snapshot.audience, PresenceAudience::Nobody));
}

#[tokio::test]
async fn a_status_whose_time_passed_while_closed_is_cleared_on_start() {
    let network = LoopbackNetwork::default();
    let local = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let store = Arc::new(crate::social::MemorySocialStore::new(local.key().clone()).unwrap());
    let clock = ManualClock::new(UnixMillis::new(1_000).unwrap());
    let core = PeerCore::open(options(
        store.clone(),
        &network,
        local.clone(),
        clock.clone(),
    ))
    .unwrap();
    core.profile_update(ProfilePatch {
        status: Some(Some(json!({"text": "away", "clearAt": 2_000}))),
        ..Default::default()
    })
    .await
    .unwrap();
    assert!(core.inner.own_record().await.unwrap().status.is_some());
    core.shutdown().await.unwrap();
    drop(core);
    clock.advance(5_000).unwrap();

    let reopened = PeerCore::open(options(store, &network, local, clock)).unwrap();
    reopened.snapshot().await.unwrap();
    let mut cleared = false;
    for _ in 0..100 {
        if reopened.inner.own_record().await.unwrap().status.is_none() {
            cleared = true;
            break;
        }
        tokio::task::yield_now().await;
    }
    assert!(cleared, "the passed status stays stored after start");
}

#[tokio::test]
async fn commands_and_inbound_streams_call_the_change_hook() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let network = LoopbackNetwork::default();
    let local = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let remote = Ed25519Signer::from_seed(&[2; 32]);
    let count = Arc::new(AtomicUsize::new(0));
    let mut peer_options = options(
        Arc::new(crate::social::MemorySocialStore::new(local.key().clone()).unwrap()),
        &network,
        local.clone(),
        ManualClock::default(),
    );
    let counted = count.clone();
    peer_options.on_change = Some(Arc::new(move || {
        counted.fetch_add(1, Ordering::SeqCst);
    }));
    let core = PeerCore::open(peer_options).unwrap();
    core.set_reachability(Reachability::Open).await.unwrap();
    assert_eq!(count.load(Ordering::SeqCst), 1);
    let stream = network
        .transport_for(remote.key().clone())
        .dial(local.key())
        .await
        .unwrap();
    stream.close();
    network.settle().await.unwrap();
    assert_eq!(count.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn an_accepted_request_notifies_before_the_stream_ends() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let case: Case = serde_json::from_value(json!({
        "name": "accept", "request_id": "outcome-accepted", "outcome": "accepted",
        "outbound_pending": true, "outbound_expires_at": 2000, "event_deadline": 2000,
        "blocked": false, "now": 1000
    }))
    .unwrap();
    let local = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let remote = Arc::new(Ed25519Signer::from_seed(&[2; 32]));
    let clock = ManualClock::new(case.now);

    let mut outcome = serde_json::from_value(fixture_body(&case, remote.key()).1).unwrap();
    proof::sign_outbound(remote.as_ref(), local.key(), &mut outcome, case.now).unwrap();

    let network = LoopbackNetwork::default();
    let store = Arc::new(crate::social::MemorySocialStore::new(local.key().clone()).unwrap());
    seed(store.as_ref(), &case, remote.key()).await;
    let count = Arc::new(AtomicUsize::new(0));
    let counted = count.clone();
    let mut peer_options = options(store, &network, local.clone(), clock);
    peer_options.on_change = Some(Arc::new(move || {
        counted.fetch_add(1, Ordering::SeqCst);
    }));
    let receiver = PeerCore::open(peer_options).unwrap();
    let stream = network
        .transport_for(remote.key().clone())
        .dial(local.key())
        .await
        .unwrap();
    stream.send(frame::encode(&outcome).unwrap()).await.unwrap();
    // the stream stays open, as a sender's would while it waits for replies.
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while count.load(Ordering::SeqCst) == 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("a new friend notifies subscribers while the stream is still open");
    let snapshot = receiver.snapshot().await.unwrap();
    assert!(snapshot
        .social
        .edges
        .iter()
        .any(|edge| edge.peer_key.as_ref() == Some(remote.key())
            && edge.status == FriendStatus::Accepted));
    stream.close();
    network.settle().await.unwrap();
}

#[test]
fn dial_meter_counts_every_device_of_a_friend_together() {
    use crate::testing::peer::{cast_key, CastName};

    let friend = cast_key(CastName::Nancy).clone();
    let stranger = cast_key(CastName::Butch).clone();
    let mut meter = DialMeter::default();

    assert_eq!(meter.count(&friend, 0), 1);
    assert_eq!(meter.count(&friend, 1_000), 2);
    assert_eq!(meter.count(&friend, 59_999), 3);
    assert_eq!(meter.count(&stranger, 59_999), 1);
    assert_eq!(meter.count(&friend, 60_000), 1);
}
