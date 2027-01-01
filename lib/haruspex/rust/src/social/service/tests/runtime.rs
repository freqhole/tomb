//! the decide, claim, run effects, finalize loop; mirrors the ts service-effects tests.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

use async_trait::async_trait;

use crate::friend::{FriendDirection, FriendEdge, FriendStatus};
use crate::identity::PeerKey;
use crate::record::{Envelope, Enveloped};
use crate::social::{
    decision_ids_for, AppGrantBody, Caller, DecisionClaimState, DecisionIds, DeltaOperation,
    Effect, EffectExecutor, EffectReceipt, EffectReport, EffectStatus, MemorySocialStore, RecordId,
    Scope, ScopedVerb, SendFriendRequestEvent, SendFriendRequestOutcome, SendRefusal, SocialDelta,
    SocialRecord, SocialRecordKind, SocialRuntime, SocialScope, SocialStore, SocialStoreError,
    SocialTransaction, UnixMillis, Verb,
};

fn peer(byte: &str) -> PeerKey {
    PeerKey::parse(&format!("ed25519-v1:{}", byte.repeat(32))).unwrap()
}

fn scope(local: &PeerKey, remote: &PeerKey) -> SocialScope {
    SocialScope {
        local_peer: local.clone(),
        peers: vec![local.clone(), remote.clone()],
        record_kinds: vec![
            SocialRecordKind::SocialPolicy,
            SocialRecordKind::AppGrant,
            SocialRecordKind::FriendEdge,
            SocialRecordKind::PendingRequest,
            SocialRecordKind::OutboundRequest,
        ],
        group_ids: Vec::new(),
    }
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

async fn seeded(local: &PeerKey, extra: Vec<SocialRecord>) -> MemorySocialStore {
    let store = MemorySocialStore::new(local.clone()).unwrap();
    let mut tx = store.begin().await.unwrap();
    let mut records = vec![grant()];
    records.extend(extra);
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
    store
}

fn event(remote: &PeerKey) -> SendFriendRequestEvent {
    SendFriendRequestEvent {
        to: remote.clone(),
        introduction: serde_json::from_value(serde_json::json!({"name": "me"})).unwrap(),
    }
}

fn ids(remote: &PeerKey, event_key: &str, request_id: &str) -> DecisionIds {
    decision_ids_for(event_key, "send_friend_request", remote, request_id, None).unwrap()
}

fn time(value: i64) -> UnixMillis {
    UnixMillis::new(value).unwrap()
}

/// records the effects it is asked to send and reports every one with `status`.
struct Recorder {
    calls: Mutex<Vec<Vec<Effect>>>,
    status: EffectStatus,
}

impl Recorder {
    fn new(status: EffectStatus) -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            status,
        }
    }

    fn count(&self) -> usize {
        self.calls.lock().unwrap().len()
    }
}

#[async_trait]
impl EffectExecutor for Recorder {
    async fn execute(&self, effects: &[Effect]) -> Vec<EffectReport> {
        self.calls.lock().unwrap().push(effects.to_vec());
        effects
            .iter()
            .map(|effect| {
                EffectReport::Executed(EffectReceipt {
                    effect_id: effect.id.clone(),
                    status: self.status,
                })
            })
            .collect()
    }
}

/// an executor that reports nothing at all, as a host that lost track of its sends would.
struct Silent;

#[async_trait]
impl EffectExecutor for Silent {
    async fn execute(&self, _effects: &[Effect]) -> Vec<EffectReport> {
        Vec::new()
    }
}

/// refuses to open a transaction after `allowed` begins, to stand in for a crash.
struct Flaky {
    inner: MemorySocialStore,
    begins: AtomicUsize,
    allowed: AtomicUsize,
}

#[async_trait]
impl SocialStore for Flaky {
    async fn begin(&self) -> Result<Box<dyn SocialTransaction>, SocialStoreError> {
        let count = self.begins.fetch_add(1, Ordering::SeqCst) + 1;
        if count > self.allowed.load(Ordering::SeqCst) {
            return Err(SocialStoreError::Unavailable {
                operation: "crashed before finalizing".to_owned(),
            });
        }
        self.inner.begin().await
    }
}

async fn outbound_count(store: &dyn SocialStore, scope: &SocialScope) -> usize {
    let mut tx = store.begin().await.unwrap();
    let snapshot = tx.load(scope).await.unwrap();
    tx.rollback().await;
    snapshot.outbound_requests.len()
}

fn first_report_status(result: &crate::social::SocialServiceResult) -> EffectStatus {
    match &result.effect_reports[0] {
        EffectReport::Executed(receipt) => receipt.status,
    }
}

#[tokio::test]
async fn claims_first_sends_once_then_finalizes_with_the_report() {
    let (local, remote) = (peer("aa"), peer("bb"));
    let store = seeded(&local, Vec::new()).await;
    let recorder = Recorder::new(EffectStatus::Completed);
    let runtime = SocialRuntime::new(&store, Caller::new("tester")).with_executor(&recorder);
    let scope = scope(&local, &remote);
    let sent = runtime
        .send_friend_request(
            &event(&remote),
            &scope,
            time(1000),
            &ids(&remote, "e1", "r1"),
        )
        .await
        .unwrap();
    assert!(matches!(
        &sent.outcome,
        SendFriendRequestOutcome::Sent { request_id } if request_id.as_str() == "r1"
    ));
    assert_eq!(first_report_status(&sent.result), EffectStatus::Completed);
    assert_eq!(recorder.count(), 1);
    assert_eq!(
        recorder.calls.lock().unwrap()[0][0].kind["type"],
        serde_json::json!("send")
    );
    assert_eq!(outbound_count(&store, &scope).await, 1);
}

#[tokio::test]
async fn a_failed_or_missing_report_still_finalizes_and_keeps_the_request() {
    let (local, remote) = (peer("aa"), peer("bb"));
    let scope = scope(&local, &remote);
    let store = seeded(&local, Vec::new()).await;
    let failing = Recorder::new(EffectStatus::Failed);
    let sent = SocialRuntime::new(&store, Caller::new("tester"))
        .with_executor(&failing)
        .send_friend_request(
            &event(&remote),
            &scope,
            time(1000),
            &ids(&remote, "e1", "r1"),
        )
        .await
        .unwrap();
    assert_eq!(first_report_status(&sent.result), EffectStatus::Failed);
    assert_eq!(outbound_count(&store, &scope).await, 1);

    let store = seeded(&local, Vec::new()).await;
    let sent = SocialRuntime::new(&store, Caller::new("tester"))
        .with_executor(&Silent)
        .send_friend_request(
            &event(&remote),
            &scope,
            time(1000),
            &ids(&remote, "e1", "r1"),
        )
        .await
        .unwrap();
    assert_eq!(first_report_status(&sent.result), EffectStatus::Failed);
}

#[tokio::test]
async fn replaying_the_same_ids_creates_no_second_record_and_no_second_send() {
    let (local, remote) = (peer("aa"), peer("bb"));
    let store = seeded(&local, Vec::new()).await;
    let recorder = Recorder::new(EffectStatus::Completed);
    let runtime = SocialRuntime::new(&store, Caller::new("tester")).with_executor(&recorder);
    let scope = scope(&local, &remote);
    let first = runtime
        .send_friend_request(
            &event(&remote),
            &scope,
            time(1000),
            &ids(&remote, "e1", "r1"),
        )
        .await
        .unwrap();
    let second = runtime
        .send_friend_request(
            &event(&remote),
            &scope,
            time(1000),
            &ids(&remote, "e1", "r1"),
        )
        .await
        .unwrap();
    assert_eq!(second.result, first.result);
    assert_eq!(recorder.count(), 1);
    assert_eq!(outbound_count(&store, &scope).await, 1);
}

#[tokio::test]
async fn new_ids_while_a_request_is_live_return_the_existing_request_without_a_send() {
    let (local, remote) = (peer("aa"), peer("bb"));
    let store = seeded(&local, Vec::new()).await;
    let recorder = Recorder::new(EffectStatus::Completed);
    let runtime = SocialRuntime::new(&store, Caller::new("tester")).with_executor(&recorder);
    let scope = scope(&local, &remote);
    runtime
        .send_friend_request(
            &event(&remote),
            &scope,
            time(1000),
            &ids(&remote, "e1", "r1"),
        )
        .await
        .unwrap();
    let again = runtime
        .send_friend_request(
            &event(&remote),
            &scope,
            time(1000),
            &ids(&remote, "e2", "r2"),
        )
        .await
        .unwrap();
    assert!(matches!(
        &again.outcome,
        SendFriendRequestOutcome::Existing { request_id } if request_id.as_str() == "r1"
    ));
    assert_eq!(recorder.count(), 1);
}

#[tokio::test]
async fn a_blocked_peer_is_refused_with_a_typed_outcome_and_no_send() {
    let (local, remote) = (peer("aa"), peer("bb"));
    let blocked = SocialRecord::FriendEdge(FriendEdge::new(
        "edge",
        Some(remote.clone()),
        None,
        FriendStatus::Blocked,
        FriendDirection::Inbound,
        1,
    ));
    let store = seeded(&local, vec![blocked]).await;
    let recorder = Recorder::new(EffectStatus::Completed);
    let sent = SocialRuntime::new(&store, Caller::new("tester"))
        .with_executor(&recorder)
        .send_friend_request(
            &event(&remote),
            &scope(&local, &remote),
            time(1000),
            &ids(&remote, "e1", "r1"),
        )
        .await
        .unwrap();
    assert_eq!(
        sent.outcome,
        SendFriendRequestOutcome::Refused(SendRefusal::Blocked)
    );
    assert_eq!(recorder.count(), 0);
}

#[tokio::test]
async fn without_an_executor_a_decision_with_effects_is_refused_and_leaves_no_claim() {
    let (local, remote) = (peer("aa"), peer("bb"));
    let store = seeded(&local, Vec::new()).await;
    let ids = ids(&remote, "e1", "r1");
    let result = SocialRuntime::new(&store, Caller::new("tester"))
        .send_friend_request(&event(&remote), &scope(&local, &remote), time(1000), &ids)
        .await;
    assert!(result.is_err());
    let claim_id = RecordId::new(format!(
        "claim/{}",
        crate::social::lock_target_for(&remote, "r1", "send_friend_request").unwrap()
    ))
    .unwrap();
    let mut tx = store.begin().await.unwrap();
    assert_eq!(tx.load_claim(&claim_id).await.unwrap(), None);
    tx.rollback().await;
}

#[tokio::test]
async fn a_claim_left_pending_by_a_crash_is_finished_by_sending_its_effects_again() {
    let (local, remote) = (peer("aa"), peer("bb"));
    let scope = scope(&local, &remote);
    let flaky = Flaky {
        inner: seeded(&local, Vec::new()).await,
        begins: AtomicUsize::new(0),
        allowed: AtomicUsize::new(1),
    };
    let recorder = Recorder::new(EffectStatus::Completed);
    let runtime = SocialRuntime::new(&flaky, Caller::new("tester")).with_executor(&recorder);
    let ids = ids(&remote, "e1", "r1");
    assert!(runtime
        .send_friend_request(&event(&remote), &scope, time(1000), &ids)
        .await
        .is_err());
    assert_eq!(recorder.count(), 1);

    flaky.allowed.store(usize::MAX, Ordering::SeqCst);
    let recovered = runtime
        .send_friend_request(&event(&remote), &scope, time(1000), &ids)
        .await
        .unwrap();
    assert!(matches!(
        &recovered.outcome,
        SendFriendRequestOutcome::Sent { request_id } if request_id.as_str() == "r1"
    ));
    assert_eq!(recorder.count(), 2);
    assert_eq!(outbound_count(&flaky.inner, &scope).await, 1);
    let mut tx = flaky.inner.begin().await.unwrap();
    let claim_id = recovered.result.decision.delta.claim.unwrap().id;
    assert!(matches!(
        tx.load_claim(&claim_id).await.unwrap(),
        Some(DecisionClaimState::Finalized { .. })
    ));
    tx.rollback().await;
}

#[tokio::test]
async fn block_and_unblock_apply_their_decisions_to_the_store() {
    let (local, remote) = (peer("aa"), peer("bb"));
    let scope = scope(&local, &remote);
    let store = seeded(&local, Vec::new()).await;
    let runtime = SocialRuntime::new(&store, Caller::new("tester"));
    let block_ids = decision_ids_for("b1", "block", &remote, "unused", Some("edge-1")).unwrap();
    runtime
        .block_peer(&remote, &scope, time(1000), &block_ids)
        .await
        .unwrap();
    let blocked = {
        let mut tx = store.begin().await.unwrap();
        let snapshot = tx.load(&scope).await.unwrap();
        tx.rollback().await;
        crate::social::list_blocked(&snapshot, &Default::default())
    };
    assert_eq!(blocked.items.len(), 1);
    runtime
        .unblock_peer(&remote, &scope, time(2000))
        .await
        .unwrap();
    let mut tx = store.begin().await.unwrap();
    let snapshot = tx.load(&scope).await.unwrap();
    tx.rollback().await;
    assert!(crate::social::list_blocked(&snapshot, &Default::default())
        .items
        .is_empty());
    assert!(snapshot.edges[0].deleted_at.is_some());
}
