use crate::friend::{FriendDirection, FriendStatus};
use crate::social::{
    DecisionClaimState, FriendOutcome, FriendRequestOutcomeEvent, SocialServiceResult,
    SocialTransaction,
};

use super::super::super::{
    core::decide_shared::{claimed, derived_id, next_rev},
    friend::{
        edge::{live_edge, upsert_edge},
        labels::pending_card,
    },
};
use super::super::RequestHookFuture;
use super::{
    claim_ref, invalid, settle_new, DecisionIds, DeltaOperation, FriendRequestStatus, Loaded,
    PeerKey, RequestId, SocialError, SocialRecord, SocialRecordKind, SocialRuntime, SocialScope,
    UnixMillis,
};

impl SocialRuntime<'_> {
    /// resolves a live incoming request and returns the outcome for the host to deliver.
    pub async fn resolve_request(
        &self,
        scope: &SocialScope,
        peer: &PeerKey,
        request_id: &RequestId,
        outcome: FriendOutcome,
        now: UnixMillis,
        ids: &DecisionIds,
    ) -> Result<(SocialServiceResult, FriendRequestOutcomeEvent), SocialError> {
        let status = match outcome {
            FriendOutcome::Accepted => FriendRequestStatus::Accepted,
            FriendOutcome::Rejected => FriendRequestStatus::Rejected,
            FriendOutcome::Unknown(_) => return Err(invalid("outcome", "unknown outcome")),
        };
        let (result, request_deadline, _) = self
            .resolve_local(scope, peer, request_id, status, now, ids, |_| {
                Box::pin(async { Ok(()) })
            })
            .await?;
        Ok((
            result,
            FriendRequestOutcomeEvent {
                request_id: request_id.clone(),
                from: scope.local_peer.clone(),
                resolved_by: scope.local_peer.clone(),
                outcome,
                resolved_at: now,
                request_deadline,
                profile: None,
            },
        ))
    }

    pub(crate) async fn ignore_friend_request<T: Send>(
        &self,
        scope: &SocialScope,
        peer: &PeerKey,
        request_id: &RequestId,
        now: UnixMillis,
        ids: &DecisionIds,
        write_ignore: impl for<'tx> FnOnce(&'tx mut dyn SocialTransaction) -> RequestHookFuture<'tx, T>
            + Send,
    ) -> Result<Option<T>, SocialError> {
        self.resolve_local(
            scope,
            peer,
            request_id,
            FriendRequestStatus::Ignored,
            now,
            ids,
            write_ignore,
        )
        .await
        .map(|(_, _, marker)| marker)
    }

    #[allow(clippy::too_many_arguments)]
    async fn resolve_local<T: Send>(
        &self,
        scope: &SocialScope,
        peer: &PeerKey,
        request_id: &RequestId,
        status: FriendRequestStatus,
        now: UnixMillis,
        ids: &DecisionIds,
        write_ignore: impl for<'tx> FnOnce(&'tx mut dyn SocialTransaction) -> RequestHookFuture<'tx, T>
            + Send,
    ) -> Result<(SocialServiceResult, Option<UnixMillis>, Option<T>), SocialError> {
        Self::require_scope(
            scope,
            peer,
            &[
                SocialRecordKind::SocialPolicy,
                SocialRecordKind::AppGrant,
                SocialRecordKind::FriendEdge,
                SocialRecordKind::PendingRequest,
            ],
        )?;
        let accepted = status == FriendRequestStatus::Accepted;
        let claim = claim_ref(ids, "resolve_request", peer, request_id.as_str())?;
        let Loaded {
            mut tx,
            snapshot,
            policy,
        } = self.load(scope, now).await?;
        let resolved = async {
            if live_edge(&snapshot, peer).is_some_and(|edge| edge.status == FriendStatus::Blocked) {
                return Err(invalid("peer", "blocked peer"));
            }
            let pending = snapshot
                .pending_requests
                .iter()
                .find(|request| {
                    request.envelope.deleted_at.is_none()
                        && request.envelope.id == request_id.as_str()
                        && request.body.from.key == *peer
                })
                .ok_or_else(|| invalid("request", "pending request not found"))?;
            let deadline = pending.body.expires_at;
            if let Some(DecisionClaimState::Finalized { result }) = tx.load_claim(&claim.id).await?
            {
                if result.decision.delta.claim.as_ref().map(|saved| {
                    (
                        saved.target.as_str(),
                        saved.decision.as_str(),
                        saved.decided_at,
                    )
                }) != Some((claim.target.as_str(), status.as_str(), now))
                {
                    return Err(invalid(
                        "claim",
                        "resolution does not match the saved claim",
                    ));
                }
                return Ok((deadline, Err(result)));
            }
            if pending.body.status != FriendRequestStatus::Pending
                || pending
                    .body
                    .expires_at
                    .is_some_and(|deadline| deadline <= now)
            {
                return Err(invalid("request", "request is not live and pending"));
            }
            let mut updated = pending.clone();
            updated.envelope.rev = next_rev(updated.envelope.rev, "pending request revision")?;
            updated.envelope.updated_at = now.get();
            updated.body.status = status.clone();
            let mut operations = vec![DeltaOperation::Upsert {
                record: SocialRecord::PendingRequest(updated),
            }];
            if accepted {
                let outbound = snapshot.outbound_requests.iter().find(|request| {
                    request.envelope.deleted_at.is_none()
                        && request.body.to.key == *peer
                        && request.body.status == FriendRequestStatus::Pending
                        && request.body.expires_at.is_none_or(|expiry| expiry > now)
                });
                if let Some(outbound) = outbound {
                    let mut answered = outbound.clone();
                    answered.envelope.rev =
                        next_rev(answered.envelope.rev, "outbound request revision")?;
                    answered.envelope.updated_at = now.get();
                    answered.body.status = FriendRequestStatus::Accepted;
                    operations.push(DeltaOperation::Upsert {
                        record: SocialRecord::OutboundRequest(answered),
                    });
                }
                operations.extend(upsert_edge(
                    &snapshot,
                    peer,
                    FriendStatus::Accepted,
                    if outbound.is_some() {
                        FriendDirection::Outbound
                    } else {
                        FriendDirection::Inbound
                    },
                    now,
                    Some(derived_id(&claim, "friend_edge")),
                    pending_card(pending),
                )?);
            }
            let decision = claimed(
                &claim,
                now,
                status.as_str(),
                &policy,
                operations,
                Vec::new(),
            );
            let marker = write_ignore(tx.as_mut()).await?;
            Ok((deadline, Ok((decision, marker))))
        }
        .await;
        match resolved {
            Ok((deadline, Ok((decision, marker)))) => {
                let result =
                    settle_new(self.store, self.executor, tx, &decision, &claim.id).await?;
                Ok((result, deadline, Some(marker)))
            }
            Ok((deadline, Err(result))) => {
                tx.commit().await?;
                Ok((result, deadline, None))
            }
            Err(error) => {
                tx.rollback().await;
                Err(error)
            }
        }
    }
}
