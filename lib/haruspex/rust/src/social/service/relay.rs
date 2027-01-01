//! host-bound relay orchestration; transport identity and origin verification stay with the host.

use crate::identity::PeerKey;

use super::super::core::decision::{claim_id_lookup_key, lock_target_for};
use super::super::{
    effective_policy, Caller, Decision, DecisionClaimState, DecisionIds, EffectiveSocialPolicy,
    FriendOutcome, FriendRequestOutcomeEvent, FriendRequestStatus, IncomingFriendRequest,
    OriginProofError, PolicyBounds, RecordId, RequestId, RequestSource, SignedOriginVerifier,
    SocialError, SocialRecordKind, SocialScope, SocialService, SocialServiceImpl,
    SocialServiceResult, SocialSnapshot, SocialStore, SocialStoreError, SocialTransaction,
    UnixMillis, Verb,
};
use super::runtime::SocialRuntime;
use super::settle::{settle_claimless, settle_existing, settle_new, EffectExecutor};
use super::RequestHookFuture;

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum RelayEvent {
    Request(IncomingFriendRequest),
    Outcome(FriendRequestOutcomeEvent),
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct RelayOriginBinding {
    pub immediate_sender: PeerKey,
    pub target: PeerKey,
    pub event: RelayEvent,
}

impl RelayOriginBinding {
    pub fn new(immediate_sender: PeerKey, target: PeerKey, event: RelayEvent) -> Self {
        Self {
            immediate_sender,
            target,
            event,
        }
    }
}

/// a trusted host verifies origin evidence against the complete binding, not just the holder.
pub trait RelayOriginVerifier: Send + Sync {
    fn verify(&self, evidence: &[u8], binding: &RelayOriginBinding) -> bool;
}

#[non_exhaustive]
pub struct RelayDelivery<'a> {
    pub target: PeerKey,
    pub evidence: &'a [u8],
    /// the holder is a relay hub the local owner has a role on and pulled itself, so it may
    /// hand over a signed first request or its answer without being a friend.
    pub used_hub: bool,
}

impl<'a> RelayDelivery<'a> {
    pub fn new(target: PeerKey, evidence: &'a [u8]) -> Self {
        Self {
            target,
            evidence,
            used_hub: false,
        }
    }

    pub fn from_used_hub(mut self, used_hub: bool) -> Self {
        self.used_hub = used_hub;
        self
    }
}

pub struct SocialRelayEngine<'a> {
    store: &'a dyn SocialStore,
    decisions: SocialServiceImpl,
    verifier: &'a dyn RelayOriginVerifier,
    executor: Option<&'a dyn EffectExecutor>,
}

#[cfg(test)]
mod tests;

fn invalid(field: &str, reason: &str) -> SocialError {
    SocialError::InvalidRecord {
        field: field.to_owned(),
        reason: reason.to_owned(),
    }
}

fn scoped(
    scope: &SocialScope,
    peers: &[&PeerKey],
    kinds: &[SocialRecordKind],
) -> Result<(), SocialError> {
    scope
        .validate()
        .map_err(|reason| invalid("scope", reason))?;
    if peers.iter().any(|peer| !scope.peers.contains(peer))
        || kinds.iter().any(|kind| !scope.record_kinds.contains(kind))
    {
        return Err(invalid("scope", "scope omits required peers or records"));
    }
    Ok(())
}

/// the stable claim id and lock target of one relay event; the kind is the ts event type.
fn claim_identity(
    ids: &DecisionIds,
    event_kind: &str,
    peer: &PeerKey,
    request: &RequestId,
) -> Result<(RecordId, String), SocialError> {
    ids.validate()
        .map_err(|reason| invalid("decision_ids", reason))?;
    let target = lock_target_for(peer, request.as_str(), event_kind)
        .map_err(|reason| invalid("claim.target", reason))?;
    let key = claim_id_lookup_key(&ids.event_key, event_kind, &target);
    let id = ids.values.get(&key).ok_or_else(|| {
        invalid(
            "decision_ids.values",
            &format!("missing stable claim id: {key}"),
        )
    })?;
    let id = RecordId::new(id.clone()).map_err(|reason| invalid("claim", reason))?;
    Ok((id, target))
}

/// the claim a relay decision takes: the stable id and the lock target the host's ids name.
fn stamp_claim(decision: &mut Decision, id: &RecordId, target: &str) -> Result<(), SocialError> {
    let claim = decision
        .delta
        .claim
        .as_mut()
        .ok_or_else(|| invalid("claim", "missing claim"))?;
    claim.id = id.clone();
    claim.target = target.to_owned();
    Ok(())
}

impl<'a> SocialRelayEngine<'a> {
    /// without a verifier, origins must carry a signed statement ([`SignedOriginVerifier`]).
    pub fn new(store: &'a dyn SocialStore, verifier: Option<&'a dyn RelayOriginVerifier>) -> Self {
        Self {
            store,
            decisions: SocialServiceImpl::default(),
            verifier: verifier.unwrap_or(&SignedOriginVerifier),
            executor: None,
        }
    }

    /// the host's port for the send effects a decision carries; without it a decision with
    /// effects is refused and leaves no claim.
    pub fn with_executor(mut self, executor: &'a dyn EffectExecutor) -> Self {
        self.executor = Some(executor);
        self
    }

    fn policy(
        &self,
        caller: &Caller,
        snapshot: &SocialSnapshot,
        now: UnixMillis,
    ) -> Result<EffectiveSocialPolicy, SocialError> {
        let policy = effective_policy(&snapshot.policy, &PolicyBounds::default())
            .map_err(|error| invalid("social_policy", &error.to_string()))?;
        if !self
            .decisions
            .can_read_write(caller, Verb::Write, &policy, snapshot, now)?
        {
            return Err(SocialStoreError::Unavailable {
                operation: "social write authorization denied".to_owned(),
            }
            .into());
        }
        Ok(policy)
    }

    /// the authenticated holder and the event origin are separate host-supplied facts.
    // public signature; a params struct is listed for a later api change.
    #[allow(clippy::too_many_arguments)]
    pub async fn deliver(
        &self,
        caller: &Caller,
        scope: &SocialScope,
        immediate_sender: &PeerKey,
        delivery: &RelayDelivery<'_>,
        event: &RelayEvent,
        now: UnixMillis,
        ids: &DecisionIds,
    ) -> Result<SocialServiceResult, SocialError> {
        self.deliver_filtered(
            caller,
            scope,
            immediate_sender,
            delivery,
            event,
            now,
            ids,
            |_, _| Box::pin(async { Ok(false) }),
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn deliver_filtered(
        &self,
        caller: &Caller,
        scope: &SocialScope,
        immediate_sender: &PeerKey,
        delivery: &RelayDelivery<'_>,
        event: &RelayEvent,
        now: UnixMillis,
        ids: &DecisionIds,
        ignored: impl for<'tx> FnOnce(&'tx mut dyn SocialTransaction, PeerKey) -> RequestHookFuture<'tx, bool>
            + Send,
    ) -> Result<SocialServiceResult, SocialError> {
        immediate_sender
            .canonical_text()
            .map_err(|_| invalid("sender", "invalid relay sender"))?;
        if delivery.target != scope.local_peer {
            return Err(invalid("target", "relay target does not match local owner"));
        }
        let (phase, peer, request_id) = match event {
            RelayEvent::Request(request) => {
                request
                    .validate()
                    .map_err(|reason| invalid("request", reason))?;
                if !matches!(
                    request.source,
                    RequestSource::Relayed | RequestSource::Gossip
                ) || request.relayed_by.as_ref() != Some(immediate_sender)
                {
                    return Err(invalid("sender", "request does not match relay sender"));
                }
                (
                    "incoming_friend_request",
                    &request.from,
                    &request.request_id,
                )
            }
            RelayEvent::Outcome(outcome) => {
                outcome
                    .validate()
                    .map_err(|reason| invalid("outcome", reason))?;
                if outcome.from != outcome.resolved_by {
                    return Err(invalid(
                        "resolver",
                        "outcome origin does not match resolver",
                    ));
                }
                ("friend_request_outcome", &outcome.from, &outcome.request_id)
            }
        };
        scoped(
            scope,
            &[peer, immediate_sender],
            &[
                SocialRecordKind::SocialPolicy,
                SocialRecordKind::AppGrant,
                SocialRecordKind::FriendEdge,
                SocialRecordKind::PendingRequest,
                SocialRecordKind::OutboundRequest,
            ],
        )?;
        let (claim_id, target) = claim_identity(ids, phase, peer, request_id)?;
        let mut tx = self.store.begin().await?;
        let snapshot = tx.load(scope).await?;
        if snapshot.local_peer != scope.local_peer {
            return Err(invalid("scope", "loaded owner does not match local peer"));
        }
        let policy = self.policy(caller, &snapshot, now)?;
        if snapshot.edges.iter().any(|edge| {
            edge.deleted_at.is_none()
                && edge.peer_key.as_ref() == Some(peer)
                && edge.status == crate::friend::FriendStatus::Blocked
        }) {
            return Err(invalid("peer", "blocked peer"));
        }
        if !delivery.used_hub
            && !snapshot.edges.iter().any(|edge| {
                edge.deleted_at.is_none()
                    && edge.peer_key.as_ref() == Some(immediate_sender)
                    && matches!(
                        edge.status,
                        crate::friend::FriendStatus::Accepted
                            | crate::friend::FriendStatus::Allowed
                    )
            })
        {
            return Err(invalid("sender", "relay sender is not an accepted friend"));
        }
        let binding = RelayOriginBinding {
            immediate_sender: immediate_sender.clone(),
            target: scope.local_peer.clone(),
            event: event.clone(),
        };
        if delivery.evidence.is_empty() {
            return Err(SocialError::OriginProof(OriginProofError::Missing));
        }
        if !self.verifier.verify(delivery.evidence, &binding) {
            return Err(SocialError::OriginProof(OriginProofError::Invalid));
        }
        if matches!(event, RelayEvent::Request(_)) {
            match ignored(tx.as_mut(), peer.clone()).await {
                Ok(false) => {}
                result => {
                    tx.rollback().await;
                    return Err(result.err().unwrap_or(SocialError::RequestSuppressed));
                }
            }
        }
        let outbound = if let RelayEvent::Outcome(outcome) = event {
            let request = snapshot
                .outbound_requests
                .iter()
                .find(|request| {
                    request.envelope.deleted_at.is_none()
                        && request.envelope.id == outcome.request_id.as_str()
                        && request.body.to.key == outcome.from
                        && request.body.expires_at == outcome.request_deadline
                })
                .ok_or_else(|| {
                    invalid(
                        "outbound_request",
                        "outcome does not match the outbound request and deadline",
                    )
                })?;
            Some(request)
        } else {
            None
        };
        if let Some(state) = tx.load_claim(&claim_id).await? {
            let saved = match &state {
                DecisionClaimState::Pending { decision } => decision,
                DecisionClaimState::Finalized { result } => &result.decision,
            };
            if saved
                .delta
                .claim
                .as_ref()
                .map(|claim| claim.target.as_str())
                != Some(target.as_str())
                || matches!(event, RelayEvent::Outcome(outcome) if saved.delta.claim.as_ref().map(|claim| claim.decision.as_str()) != Some(outcome.outcome.as_str()))
            {
                return Err(invalid(
                    "claim",
                    "relay event does not match the saved claim",
                ));
            }
            return settle_existing(self.store, self.executor, tx, &claim_id, state).await;
        }
        if outbound.is_some_and(|request| {
            request.body.status != FriendRequestStatus::Pending
                || request
                    .body
                    .expires_at
                    .is_some_and(|deadline| deadline <= now)
        }) {
            return Err(invalid(
                "outbound_request",
                "outcome requires a live pending request",
            ));
        }
        let mut decision = match event {
            RelayEvent::Request(request) => self
                .decisions
                .incoming_friend_request(caller, &snapshot, request, &policy, now, ids)?,
            RelayEvent::Outcome(outcome) => self
                .decisions
                .friend_request_outcome(caller, &snapshot, outcome, &policy, now, ids)?,
        };
        if decision.delta.claim.is_none() {
            return settle_claimless(tx, decision).await;
        }
        stamp_claim(&mut decision, &claim_id, &target)?;
        settle_new(self.store, self.executor, tx, &decision, &claim_id).await
    }

    // public signature; a params struct is listed for a later api change.
    #[allow(clippy::too_many_arguments)]
    pub async fn resolve_request(
        &self,
        caller: &Caller,
        scope: &SocialScope,
        peer: &PeerKey,
        request_id: &RequestId,
        outcome: FriendOutcome,
        now: UnixMillis,
        ids: &DecisionIds,
    ) -> Result<(SocialServiceResult, FriendRequestOutcomeEvent), SocialError> {
        SocialRuntime::new(self.store, caller.clone())
            .resolve_request(scope, peer, request_id, outcome, now, ids)
            .await
    }
}
