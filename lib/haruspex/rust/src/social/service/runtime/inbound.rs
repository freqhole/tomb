use crate::social::{
    DecisionClaimState, DecisionIds, OriginProofError, RelayDelivery, RelayEvent,
    RelayOriginBinding, RequestSource, SignedOriginVerifier, SocialError, SocialRecordKind,
    SocialScope, SocialService, SocialServiceResult, UnixMillis,
};
use crate::{friend::FriendStatus, identity::PeerKey};

use super::super::super::{core::decide_shared::claimless, friend::edge::live_edge};
use super::super::settle::settle_claimless;
use super::{claim_ref, invalid, settle_existing, settle_new, Loaded, SocialRuntime};

impl SocialRuntime<'_> {
    /// verifies the origin against the authenticated stream peer before settling a direct event.
    /// the boolean reports whether a finalized claim was replayed.
    pub async fn receive_direct(
        &self,
        scope: &SocialScope,
        sender: &PeerKey,
        delivery: RelayDelivery<'_>,
        event: RelayEvent,
        now: UnixMillis,
        ids: &DecisionIds,
    ) -> Result<(SocialServiceResult, bool), SocialError> {
        if delivery.target != scope.local_peer {
            return Err(invalid(
                "target",
                "direct target does not match local owner",
            ));
        }
        let (phase, request_id) = match &event {
            RelayEvent::Request(request)
                if &request.from == sender
                    && request.source == RequestSource::Direct
                    && request.relayed_by.is_none() =>
            {
                ("incoming_friend_request", &request.request_id)
            }
            RelayEvent::Outcome(outcome)
                if &outcome.from == sender && &outcome.resolved_by == sender =>
            {
                ("friend_request_outcome", &outcome.request_id)
            }
            _ => return Err(invalid("sender", "event does not match direct sender")),
        };
        Self::require_scope(
            scope,
            sender,
            &[
                SocialRecordKind::SocialPolicy,
                SocialRecordKind::AppGrant,
                SocialRecordKind::FriendEdge,
                SocialRecordKind::PendingRequest,
                SocialRecordKind::OutboundRequest,
            ],
        )?;
        let claim = claim_ref(ids, phase, sender, request_id.as_str())?;
        if delivery.evidence.is_empty() {
            return Err(SocialError::OriginProof(OriginProofError::Missing));
        }
        let binding = RelayOriginBinding::new(sender.clone(), delivery.target, event);
        if SignedOriginVerifier
            .verify_evidence(delivery.evidence, &binding, Some(sender), &[])
            .is_none()
        {
            return Err(SocialError::OriginProof(OriginProofError::Invalid));
        }

        let Loaded {
            mut tx,
            snapshot,
            policy,
        } = self.load(scope, now).await?;
        let decided = async {
            if live_edge(&snapshot, sender).is_some_and(|edge| edge.status == FriendStatus::Blocked)
            {
                return Ok(Ok(claimless(Vec::new())));
            }
            if let Some(existing) = tx.load_claim(&claim.id).await? {
                let saved = match &existing {
                    DecisionClaimState::Pending { decision } => decision,
                    DecisionClaimState::Finalized { result } => &result.decision,
                };
                if saved
                    .delta
                    .claim
                    .as_ref()
                    .is_none_or(|saved| saved.target != claim.target)
                {
                    return Err(invalid(
                        "claim",
                        "direct event does not match the saved claim",
                    ));
                }
                return Ok(Err(existing));
            }
            let decision = match &binding.event {
                RelayEvent::Request(event) => self.decisions.incoming_friend_request(
                    &self.caller,
                    &snapshot,
                    event,
                    &policy,
                    now,
                    ids,
                ),
                RelayEvent::Outcome(event) => self.decisions.friend_request_outcome(
                    &self.caller,
                    &snapshot,
                    event,
                    &policy,
                    now,
                    ids,
                ),
            }?;
            Ok(Ok(decision))
        }
        .await;
        match decided {
            Ok(Err(existing)) => {
                let replayed = matches!(existing, DecisionClaimState::Finalized { .. });
                let result =
                    settle_existing(self.store, self.executor, tx, &claim.id, existing).await?;
                Ok((result, replayed))
            }
            Ok(Ok(decision))
                if decision.delta.operations.is_empty() && decision.effects.is_empty() =>
            {
                tx.rollback().await;
                Ok((
                    SocialServiceResult {
                        decision,
                        effect_reports: Vec::new(),
                    },
                    false,
                ))
            }
            Ok(Ok(decision)) if decision.delta.claim.is_none() => {
                Ok((settle_claimless(tx, decision).await?, false))
            }
            Ok(Ok(decision)) => Ok((
                settle_new(self.store, self.executor, tx, &decision, &claim.id).await?,
                false,
            )),
            Err(error) => {
                tx.rollback().await;
                Err(error)
            }
        }
    }
}
