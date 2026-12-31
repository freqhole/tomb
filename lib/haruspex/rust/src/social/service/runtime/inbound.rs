use crate::social::{
    DecisionClaimState, DecisionIds, OriginProofError, RelayDelivery, RelayEvent,
    RelayOriginBinding, RequestSource, SignedOriginVerifier, SocialError, SocialRecordKind,
    SocialScope, SocialService, SocialServiceResult, UnixMillis,
};
use crate::{devices::DeviceOp, friend::FriendStatus, identity::PeerKey};
use serde_json::Value;

use super::super::super::{
    core::decide_shared::claimless,
    friend::edge::live_edge,
    mutuals,
    request::wire::{request_apps, REQUEST_APPS_KEY},
    DeltaOperation, SocialRecord,
};
use super::super::settle::settle_claimless;
use super::{claim_ref, invalid, settle_existing, settle_new, Loaded, SocialRuntime};

/// a direct event bound to its author, recipient and authenticated device.
pub(crate) struct DirectEvent {
    binding: RelayOriginBinding,
    proved: Vec<DeviceOp>,
}

impl DirectEvent {
    pub(crate) fn verify(
        author: &PeerKey,
        device: &PeerKey,
        delivery: RelayDelivery<'_>,
        event: RelayEvent,
        held: &[DeviceOp],
    ) -> Result<Self, SocialError> {
        match &event {
            RelayEvent::Request(request)
                if &request.from == author
                    && request.source == RequestSource::Direct
                    && request.relayed_by.is_none() => {}
            RelayEvent::Outcome(outcome)
                if &outcome.from == author && &outcome.resolved_by == author => {}
            _ => return Err(invalid("sender", "event does not match direct author")),
        }
        if delivery.evidence.is_empty() {
            return Err(SocialError::OriginProof(OriginProofError::Missing));
        }
        let binding = RelayOriginBinding::new(author.clone(), delivery.target, event);
        let proved = SignedOriginVerifier
            .verify_evidence(delivery.evidence, &binding, Some(device), held)
            .ok_or(SocialError::OriginProof(OriginProofError::Invalid))?;
        Ok(Self { binding, proved })
    }

    pub(crate) fn proved(&self) -> &[DeviceOp] {
        &self.proved
    }
}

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
        let direct = DirectEvent::verify(sender, sender, delivery, event, &[])?;
        self.receive_verified_direct(scope, direct, now, ids, None, None)
            .await
    }

    pub(crate) async fn receive_verified_direct(
        &self,
        scope: &SocialScope,
        direct: DirectEvent,
        now: UnixMillis,
        ids: &DecisionIds,
        apps: Option<&Value>,
        mutuals: Option<&Value>,
    ) -> Result<(SocialServiceResult, bool), SocialError> {
        let binding = direct.binding;
        if binding.target != scope.local_peer {
            return Err(invalid(
                "target",
                "direct target does not match local owner",
            ));
        }
        let (sender, phase, request_id) = match &binding.event {
            RelayEvent::Request(request) => (
                &request.from,
                "incoming_friend_request",
                &request.request_id,
            ),
            RelayEvent::Outcome(outcome) => {
                (&outcome.from, "friend_request_outcome", &outcome.request_id)
            }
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
            let mut decision = match &binding.event {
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
            if matches!(binding.event, RelayEvent::Request(_)) {
                let apps = request_apps(apps);
                let ticket = mutuals
                    .and_then(mutuals::MutualsTicket::read)
                    .and_then(|ticket| serde_json::to_value(ticket).ok());
                for op in &mut decision.delta.operations {
                    if let DeltaOperation::Upsert {
                        record: SocialRecord::PendingRequest(request),
                    } = op
                    {
                        if !apps.is_empty() {
                            request
                                .extra
                                .insert(REQUEST_APPS_KEY, serde_json::json!(apps));
                        }
                        if let Some(ticket) = &ticket {
                            request
                                .extra
                                .insert(mutuals::MUTUALS_TICKET_KEY, ticket.clone());
                        }
                    }
                }
            }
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
