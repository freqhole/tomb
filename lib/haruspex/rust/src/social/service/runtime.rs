//! the local-command side of the social orchestration: send a request, block, unblock, remove
//! and prune. sends follow the decide, claim, run effects, finalize loop; the rest apply their
//! claimless decision in one transaction.

use std::{future::Future, pin::Pin};

use super::super::core::decide_shared::claim_ref;
use super::super::core::decision::request_id_lookup_key;
use super::super::request::decide_local::SendFriendRequestEvent;
use super::super::{
    effective_policy, Caller, Decision, DecisionIds, DeltaOperation, EffectiveSocialPolicy,
    FriendRequestStatus, PolicyBounds, RequestId, SocialError, SocialRecord, SocialRecordKind,
    SocialScope, SocialService, SocialServiceImpl, SocialServiceResult, SocialSnapshot,
    SocialStore, SocialStoreError, SocialTransaction, UnixMillis, Verb,
};
use super::settle::{settle_existing, settle_new, EffectExecutor};
use crate::identity::PeerKey;

mod friend;
mod inbound;
mod resolve;

type StageFuture<'tx, T, E> = Pin<Box<dyn Future<Output = Result<T, E>> + Send + 'tx>>;
type FriendStage<'a, T, E> = Box<
    dyn for<'tx> FnOnce(&'tx mut dyn SocialTransaction, &'tx Decision) -> StageFuture<'tx, T, E>
        + Send
        + 'a,
>;

pub(crate) use inbound::DirectEvent;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendRefusal {
    SelfRequest,
    Blocked,
    AlreadyFriend,
    DuplicatePending,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SendFriendRequestOutcome {
    Sent {
        request_id: RequestId,
    },
    /// a live request to the peer already exists; nothing was sent.
    Existing {
        request_id: RequestId,
    },
    Refused(SendRefusal),
}

#[derive(Debug, Clone, PartialEq)]
pub struct SentFriendRequest {
    pub result: SocialServiceResult,
    pub outcome: SendFriendRequestOutcome,
}

pub struct SocialRuntime<'a> {
    store: &'a dyn SocialStore,
    decisions: SocialServiceImpl,
    caller: Caller,
    executor: Option<&'a dyn EffectExecutor>,
}

fn invalid(field: &str, reason: &str) -> SocialError {
    SocialError::InvalidRecord {
        field: field.to_owned(),
        reason: reason.to_owned(),
    }
}

struct Loaded {
    tx: Box<dyn SocialTransaction>,
    snapshot: SocialSnapshot,
    policy: EffectiveSocialPolicy,
}

impl<'a> SocialRuntime<'a> {
    pub fn new(store: &'a dyn SocialStore, caller: Caller) -> Self {
        Self {
            store,
            decisions: SocialServiceImpl::default(),
            caller,
            executor: None,
        }
    }

    /// the host's port for the sends a decision carries; without it a decision with effects is
    /// refused and leaves no claim.
    pub fn with_executor(mut self, executor: &'a dyn EffectExecutor) -> Self {
        self.executor = Some(executor);
        self
    }

    /// replaces the decision service, for example one built with a local card for auto-replies.
    pub fn with_decisions(mut self, decisions: SocialServiceImpl) -> Self {
        self.decisions = decisions;
        self
    }

    fn require_scope(
        scope: &SocialScope,
        peer: &PeerKey,
        kinds: &[SocialRecordKind],
    ) -> Result<(), SocialError> {
        scope
            .validate()
            .map_err(|reason| invalid("scope", reason))?;
        if !scope.peers.contains(peer) {
            return Err(invalid("scope.peers", "scope must include the peer"));
        }
        if kinds.iter().any(|kind| !scope.record_kinds.contains(kind)) {
            return Err(invalid(
                "scope.record_kinds",
                "scope omits records required for the command",
            ));
        }
        Ok(())
    }

    /// opens a transaction, loads the scope and requires write access to the friends dataset.
    async fn load(&self, scope: &SocialScope, now: UnixMillis) -> Result<Loaded, SocialError> {
        let mut tx = self.store.begin().await?;
        let loaded = async {
            let snapshot = tx.load(scope).await?;
            if snapshot.local_peer != scope.local_peer {
                return Err(invalid("scope", "loaded owner does not match local peer"));
            }
            let policy = effective_policy(&snapshot.policy, &PolicyBounds::default())
                .map_err(|error| invalid("social_policy", &error.to_string()))?;
            if !self
                .decisions
                .can_read_write(&self.caller, Verb::Write, &policy, &snapshot, now)?
            {
                return Err(SocialStoreError::Unavailable {
                    operation: "social write authorization denied".to_owned(),
                }
                .into());
            }
            Ok((snapshot, policy))
        }
        .await;
        match loaded {
            Ok((snapshot, policy)) => Ok(Loaded {
                tx,
                snapshot,
                policy,
            }),
            Err(error) => {
                tx.rollback().await;
                Err(error)
            }
        }
    }

    /// creates an outbound request for `event.to` and sends it. replaying the same ids replays
    /// the saved claim: no second record and no second send. a peer who is blocked, already a
    /// friend, ourselves or already has a live request is refused with a claimed drop decision.
    pub async fn send_friend_request(
        &self,
        event: &SendFriendRequestEvent,
        scope: &SocialScope,
        now: UnixMillis,
        ids: &DecisionIds,
    ) -> Result<SentFriendRequest, SocialError> {
        self.send_friend_request_inner::<(), SocialError>(event, scope, now, ids, None)
            .await
            .map(|(sent, _)| sent)
    }

    pub(crate) async fn stage_friend_request<T: Send, E: From<SocialError> + Send>(
        &self,
        event: &SendFriendRequestEvent,
        scope: &SocialScope,
        now: UnixMillis,
        ids: &DecisionIds,
        stage: impl for<'tx> FnOnce(&'tx mut dyn SocialTransaction, &'tx Decision) -> StageFuture<'tx, T, E>
            + Send,
    ) -> Result<(SentFriendRequest, Option<T>), E> {
        self.send_friend_request_inner(event, scope, now, ids, Some(Box::new(stage)))
            .await
    }

    async fn send_friend_request_inner<T: Send, E: From<SocialError> + Send>(
        &self,
        event: &SendFriendRequestEvent,
        scope: &SocialScope,
        now: UnixMillis,
        ids: &DecisionIds,
        stage: Option<FriendStage<'_, T, E>>,
    ) -> Result<(SentFriendRequest, Option<T>), E> {
        Self::require_scope(
            scope,
            &event.to,
            &[
                SocialRecordKind::SocialPolicy,
                SocialRecordKind::AppGrant,
                SocialRecordKind::FriendEdge,
                SocialRecordKind::OutboundRequest,
            ],
        )?;
        ids.validate()
            .map_err(|reason| invalid("decision_ids", reason))?;
        let request_key = request_id_lookup_key(&ids.event_key);
        let request_id = ids
            .values
            .get(&request_key)
            .ok_or_else(|| invalid("decision_ids.values", "missing request id"))?;
        let request_id =
            RequestId::new(request_id.as_str()).map_err(|reason| invalid("request id", reason))?;
        let claim = claim_ref(ids, "send_friend_request", &event.to, request_id.as_str())?;

        let Loaded {
            mut tx,
            snapshot,
            policy,
        } = self.load(scope, now).await?;
        let mut queued = None;
        let settled = match tx.load_claim(&claim.id).await {
            Err(error) => {
                tx.rollback().await;
                Err(error.into())
            }
            Ok(Some(existing)) => {
                settle_existing(self.store, self.executor, tx, &claim.id, existing).await
            }
            Ok(None) => {
                match self.decisions.send_friend_request(
                    &self.caller,
                    &snapshot,
                    event,
                    &policy,
                    now,
                    ids,
                ) {
                    Err(error) => {
                        tx.rollback().await;
                        Err(error)
                    }
                    Ok(decision)
                        if decision.delta.claim.as_ref().map(|c| &c.id) != Some(&claim.id) =>
                    {
                        tx.rollback().await;
                        Err(invalid(
                            "claim",
                            "decision claim does not match the request",
                        ))
                    }
                    Ok(mut decision) => {
                        if let Some(stage) = stage.filter(|_| !decision.effects.is_empty()) {
                            match stage(tx.as_mut(), &decision).await {
                                Ok(item) => queued = Some(item),
                                Err(error) => {
                                    tx.rollback().await;
                                    return Err(error);
                                }
                            }
                            decision.effects.clear();
                        }
                        settle_new(self.store, self.executor, tx, &decision, &claim.id).await
                    }
                }
            }
        }?;
        let outcome = send_outcome(&settled, &snapshot, &event.to);
        Ok((
            SentFriendRequest {
                result: settled,
                outcome,
            },
            queued,
        ))
    }

    async fn apply_local<F>(
        &self,
        scope: &SocialScope,
        now: UnixMillis,
        decide: F,
    ) -> Result<Decision, SocialError>
    where
        F: FnOnce(&SocialSnapshot, &EffectiveSocialPolicy) -> Result<Decision, SocialError>,
    {
        let Loaded {
            mut tx,
            snapshot,
            policy,
        } = self.load(scope, now).await?;
        let decision = match decide(&snapshot, &policy) {
            Ok(decision) => decision,
            Err(error) => {
                tx.rollback().await;
                return Err(error);
            }
        };
        if let Err(error) = tx.apply(decision.delta.clone()).await {
            tx.rollback().await;
            return Err(error.into());
        }
        tx.commit().await?;
        Ok(decision)
    }

    /// blocking sets the edge to blocked and settles the peer's requests locally.
    pub async fn block_peer(
        &self,
        peer: &PeerKey,
        scope: &SocialScope,
        now: UnixMillis,
        ids: &DecisionIds,
    ) -> Result<Decision, SocialError> {
        Self::require_scope(scope, peer, &LOCAL_KINDS)?;
        self.apply_local(scope, now, |snapshot, policy| {
            self.decisions
                .block_peer(&self.caller, snapshot, peer, policy, now, ids)
        })
        .await
    }

    /// unblocking soft-deletes the blocked edge; a peer that is not blocked is left alone.
    pub async fn unblock_peer(
        &self,
        peer: &PeerKey,
        scope: &SocialScope,
        now: UnixMillis,
    ) -> Result<Decision, SocialError> {
        Self::require_scope(scope, peer, &LOCAL_KINDS)?;
        self.apply_local(scope, now, |snapshot, policy| {
            self.decisions
                .unblock_peer(&self.caller, snapshot, peer, policy, now)
        })
        .await
    }

    /// removing a friend soft-deletes the edge and cancels a request still waiting for them.
    pub async fn remove_friend(
        &self,
        peer: &PeerKey,
        scope: &SocialScope,
        now: UnixMillis,
    ) -> Result<Decision, SocialError> {
        Self::require_scope(scope, peer, &LOCAL_KINDS)?;
        self.apply_local(scope, now, |snapshot, policy| {
            self.decisions
                .remove_friend(&self.caller, snapshot, peer, policy, now)
        })
        .await
    }

    /// soft-deletes requests past their deadline.
    pub async fn prune_expired(
        &self,
        scope: &SocialScope,
        now: UnixMillis,
    ) -> Result<Decision, SocialError> {
        scope
            .validate()
            .map_err(|reason| invalid("scope", reason))?;
        if [
            SocialRecordKind::SocialPolicy,
            SocialRecordKind::AppGrant,
            SocialRecordKind::PendingRequest,
            SocialRecordKind::OutboundRequest,
        ]
        .iter()
        .any(|kind| !scope.record_kinds.contains(kind))
        {
            return Err(invalid(
                "scope.record_kinds",
                "scope omits records required for pruning",
            ));
        }
        self.apply_local(scope, now, |snapshot, policy| {
            self.decisions
                .prune_expired(&self.caller, snapshot, policy, now)
        })
        .await
    }
}

const LOCAL_KINDS: [SocialRecordKind; 3] = [
    SocialRecordKind::SocialPolicy,
    SocialRecordKind::AppGrant,
    SocialRecordKind::FriendEdge,
];

fn send_outcome(
    result: &SocialServiceResult,
    snapshot: &SocialSnapshot,
    to: &PeerKey,
) -> SendFriendRequestOutcome {
    let decision = result
        .decision
        .delta
        .claim
        .as_ref()
        .map(|claim| claim.decision.as_str());
    let created = result
        .decision
        .delta
        .operations
        .iter()
        .find_map(|operation| match operation {
            DeltaOperation::Upsert {
                record: SocialRecord::OutboundRequest(request),
            } => RequestId::new(request.envelope.id.as_str()).ok(),
            _ => None,
        });
    match (decision, created) {
        (Some("sent"), Some(request_id)) => return SendFriendRequestOutcome::Sent { request_id },
        (Some("drop_self"), _) => {
            return SendFriendRequestOutcome::Refused(SendRefusal::SelfRequest)
        }
        (Some("drop_blocked"), _) => {
            return SendFriendRequestOutcome::Refused(SendRefusal::Blocked)
        }
        (Some("drop_already_friend"), _) => {
            return SendFriendRequestOutcome::Refused(SendRefusal::AlreadyFriend)
        }
        _ => {}
    }
    snapshot
        .outbound_requests
        .iter()
        .find(|request| {
            request.body.to.key == *to
                && request.body.status == FriendRequestStatus::Pending
                && request.envelope.deleted_at.is_none()
        })
        .and_then(|request| RequestId::new(request.envelope.id.as_str()).ok())
        .map_or(
            SendFriendRequestOutcome::Refused(SendRefusal::DuplicatePending),
            |request_id| SendFriendRequestOutcome::Existing { request_id },
        )
}
