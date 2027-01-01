//! social service decisions with authorization-critical caller context.

mod friend;
pub(super) mod relay;
pub(super) mod runtime;
pub(super) mod settle;
#[cfg(test)]
mod tests;

type RequestHookFuture<'tx, T> =
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<T, SocialError>> + Send + 'tx>>;

use crate::friend::{FriendDirection, FriendStatus};
use crate::record::{Envelope, Ext, ExtRegistry, PresentationV1, RecordLimits};

use super::core::decide_shared::{
    claim_ref, claimed, claimless, derived_id, next_rev, send_effect,
};
use super::friend::edge::{live_edge, upsert_edge};
use super::friend::labels::{normalize_contact_card, ContactCardInput};
use super::request::decide_local::{self, SendFriendRequestEvent};
use super::request::wire::{friend_outcome_body, SenderProfile};
use super::{
    authorize, evaluate_accept_rules, AcceptAction, AcceptDecision, AcceptFacts,
    AuthorizationDecision, Avatar, Caller, Decision, DecisionIds, DeltaOperation,
    EffectiveSocialPolicy, FriendRequestOutcomeEvent, IncomingFriendRequest, PartyRef,
    PendingRequest, PendingRequestBody, ProfileCard, RequestSource, Scope, SocialError,
    SocialRecord, SocialSnapshot, SocialStoreError, UnixMillis, Verb,
};

/// authorization checks are made for every social service entry point.
pub trait SocialService: Send + Sync {
    fn incoming_friend_request(
        &self,
        caller: &Caller,
        snapshot: &SocialSnapshot,
        event: &IncomingFriendRequest,
        policy: &EffectiveSocialPolicy,
        now: UnixMillis,
        ids: &DecisionIds,
    ) -> Result<Decision, SocialError>;

    fn friend_request_outcome(
        &self,
        caller: &Caller,
        snapshot: &SocialSnapshot,
        event: &FriendRequestOutcomeEvent,
        policy: &EffectiveSocialPolicy,
        now: UnixMillis,
        ids: &DecisionIds,
    ) -> Result<Decision, SocialError>;

    /// creates an outbound request and the send effect that delivers it.
    fn send_friend_request(
        &self,
        caller: &Caller,
        snapshot: &SocialSnapshot,
        event: &SendFriendRequestEvent,
        policy: &EffectiveSocialPolicy,
        now: UnixMillis,
        ids: &DecisionIds,
    ) -> Result<Decision, SocialError>;

    /// sets the peer's edge to blocked, creating one if needed.
    fn block_peer(
        &self,
        caller: &Caller,
        snapshot: &SocialSnapshot,
        peer: &crate::identity::PeerKey,
        policy: &EffectiveSocialPolicy,
        now: UnixMillis,
        ids: &DecisionIds,
    ) -> Result<Decision, SocialError>;

    /// soft-deletes a blocked edge so the peer may ask again; any other state is left alone.
    fn unblock_peer(
        &self,
        caller: &Caller,
        snapshot: &SocialSnapshot,
        peer: &crate::identity::PeerKey,
        policy: &EffectiveSocialPolicy,
        now: UnixMillis,
    ) -> Result<Decision, SocialError>;

    /// tombstones the peer's edge.
    fn remove_friend(
        &self,
        caller: &Caller,
        snapshot: &SocialSnapshot,
        peer: &crate::identity::PeerKey,
        policy: &EffectiveSocialPolicy,
        now: UnixMillis,
    ) -> Result<Decision, SocialError>;

    /// tombstones request records past their deadline.
    fn prune_expired(
        &self,
        caller: &Caller,
        snapshot: &SocialSnapshot,
        policy: &EffectiveSocialPolicy,
        now: UnixMillis,
    ) -> Result<Decision, SocialError>;
}

#[derive(Debug, Clone)]
pub struct SocialServiceImpl {
    registry: ExtRegistry,
    local_profile: Option<SenderProfile>,
}

impl Default for SocialServiceImpl {
    fn default() -> Self {
        Self::new(ExtRegistry::standard())
    }
}

impl SocialServiceImpl {
    pub fn new(registry: ExtRegistry) -> Self {
        Self {
            registry,
            local_profile: None,
        }
    }

    /// the local card used in replies the engine sends on its own (auto-accept and auto-reject).
    pub fn with_local_profile(mut self, profile: SenderProfile) -> Self {
        self.local_profile = Some(profile);
        self
    }

    pub(super) fn require_write(
        &self,
        caller: &Caller,
        snapshot: &SocialSnapshot,
        policy: &EffectiveSocialPolicy,
        now: UnixMillis,
        operation: &str,
    ) -> Result<(), SocialError> {
        if self.can_read_write(caller, Verb::Write, policy, snapshot, now)? {
            Ok(())
        } else {
            Err(SocialStoreError::Unavailable {
                operation: format!("{operation} authorization denied"),
            }
            .into())
        }
    }

    pub(crate) fn restore_confirmed_friend(
        &self,
        snapshot: &SocialSnapshot,
        peer: &crate::identity::PeerKey,
        now: UnixMillis,
        id: crate::social::RecordId,
    ) -> Result<Decision, SocialError> {
        if snapshot.edges.iter().any(|edge| {
            edge.peer_key.as_ref() == Some(peer)
                && (edge.deleted_at.is_some() || edge.status == FriendStatus::Blocked)
        }) {
            return Ok(claimless(Vec::new()));
        }
        Ok(claimless(upsert_edge(
            snapshot,
            peer,
            FriendStatus::Accepted,
            FriendDirection::Outbound,
            now,
            Some(id.into_string()),
            None,
        )?))
    }
}

impl SocialServiceImpl {
    pub(crate) fn can_read_write(
        &self,
        caller: &Caller,
        verb: Verb,
        policy: &EffectiveSocialPolicy,
        snapshot: &SocialSnapshot,
        now: UnixMillis,
    ) -> Result<bool, SocialError> {
        let grants = crate::social::grants_from_records_with_policy(
            &snapshot.app_grants,
            RecordLimits::default(),
            &self.registry,
        )
        .map_err(|reason| SocialError::InvalidRecord {
            field: "app grant records".to_owned(),
            reason,
        })?;
        Ok(authorize(
            &policy.apps,
            &grants,
            &self.registry,
            caller,
            &Scope::Dataset {
                name: "friends".to_owned(),
            },
            verb,
            now.get(),
        ) == AuthorizationDecision::Allow)
    }
}

impl SocialService for SocialServiceImpl {
    fn incoming_friend_request(
        &self,
        caller: &Caller,
        snapshot: &SocialSnapshot,
        event: &IncomingFriendRequest,
        policy: &EffectiveSocialPolicy,
        now: UnixMillis,
        ids: &DecisionIds,
    ) -> Result<Decision, SocialError> {
        self.require_write(caller, snapshot, policy, now, "incoming friend request")?;
        event
            .validate()
            .map_err(|reason| SocialError::InvalidRecord {
                field: "incoming friend request".to_owned(),
                reason: reason.to_owned(),
            })?;
        let claim = claim_ref(
            ids,
            "incoming_friend_request",
            &event.from,
            event.request_id.as_str(),
        )?;
        let drop = |reason: &str| Ok(claimed(&claim, now, reason, policy, Vec::new(), Vec::new()));
        if live_edge(snapshot, &event.from).is_some_and(|edge| edge.status == FriendStatus::Blocked)
        {
            return Ok(claimless(Vec::new()));
        }

        let direct_enabled = policy.request_mode == super::RequestMode::Everyone;
        let source_enabled = match &event.source {
            RequestSource::Direct => direct_enabled,
            RequestSource::Relayed => {
                direct_enabled
                    && policy.accept.relayed_requests == super::IndirectRequestMode::SameAsDirect
            }
            RequestSource::Gossip => {
                direct_enabled
                    && policy.accept.gossip_invites == super::IndirectRequestMode::SameAsDirect
            }
            RequestSource::Unknown(_) => false,
        };
        if !source_enabled {
            return drop("drop_request_mode");
        }

        let existing = snapshot
            .pending_requests
            .iter()
            .find(|request| request.envelope.id == event.request_id.as_str());
        let outbound = snapshot.outbound_requests.iter().find(|request| {
            request.envelope.deleted_at.is_none()
                && request.body.to.key == event.from
                && request.body.status == super::FriendRequestStatus::Pending
                && request.body.expires_at.is_none_or(|expiry| expiry > now)
        });
        let edge = live_edge(snapshot, &event.from);
        let facts = AcceptFacts {
            is_friend: edge.is_some_and(|edge| {
                matches!(
                    edge.status,
                    crate::friend::FriendStatus::Accepted | crate::friend::FriendStatus::Allowed
                )
            }),
            has_outbound_request: outbound.is_some(),
            friend_status: edge.map(|edge| edge.status),
            known_identity: false,
            vouched_sources: Vec::new(),
            access: Vec::new(),
            relayed_by: None,
            valid_invite_code: false,
        };
        let accept = evaluate_accept_rules(&policy.accept.rules, &facts).map_err(|error| {
            SocialError::InvalidRecord {
                field: "accept.rules".to_owned(),
                reason: error.to_string(),
            }
        })?;
        let status = match accept {
            AcceptDecision::Blocked => {
                return Ok(claimless(Vec::new()));
            }
            AcceptDecision::Action {
                action: AcceptAction::Ignore,
                ..
            } => {
                return drop("ignore");
            }
            AcceptDecision::Action {
                action: AcceptAction::Accept,
                ..
            } => super::FriendRequestStatus::Accepted,
            AcceptDecision::Action {
                action: AcceptAction::Pending,
                ..
            } => super::FriendRequestStatus::Pending,
            AcceptDecision::Action {
                action: AcceptAction::Reject,
                ..
            } => super::FriendRequestStatus::Rejected,
        };
        let deadline = super::calculate_friend_request_deadline(
            now,
            event.sent_at,
            event.expires_at,
            existing.and_then(|request| request.body.expires_at),
            i64::from(policy.relay.ttl_days),
        )
        .map_err(|error| SocialError::InvalidRecord {
            field: "incoming friend request expiry".to_owned(),
            reason: error.to_string(),
        })?;
        if deadline <= now {
            return drop("drop_expired");
        }
        let mut profile_ext = Ext::new();
        if let Some(accent) = event.introduction.accent {
            profile_ext
                .set_typed("presentation", &PresentationV1::new(Some(accent)))
                .map_err(|error| SocialError::InvalidRecord {
                    field: "incoming profile presentation".to_owned(),
                    reason: error.to_string(),
                })?;
        }
        let avatar = event.introduction.avatar.as_deref().map(|value| {
            value.strip_prefix("blake3:").map_or_else(
                || Avatar::DataUrl(value.to_owned()),
                |hash| Avatar::Blake3(hash.to_owned()),
            )
        });
        let from = PartyRef::new(
            event.from.clone(),
            Some(ProfileCard {
                display_name: Some(event.introduction.name.clone()),
                bio: event.introduction.bio.clone(),
                avatar,
                ext: profile_ext,
            }),
        );
        let body: PendingRequestBody = serde_json::from_value(serde_json::json!({
            "request_id": event.request_id.as_str(),
            "from": from,
            "received_at": now,
            "status": status.as_str(),
            "relayed_by": event.relayed_by,
            "expires_at": deadline,
            "message": event.introduction.message,
            "via": event.introduction.via,
            "vouched_by": event.introduction.vouched_by
        }))
        .map_err(|reason| SocialError::InvalidRecord {
            field: "incoming friend request".to_owned(),
            reason: reason.to_string(),
        })?;
        let envelope = if let Some(existing) = existing {
            let mut envelope = existing.envelope.clone();
            envelope.rev = envelope
                .rev
                .checked_add(1)
                .filter(|revision| *revision <= super::MAX_UNIX_MILLIS as u64)
                .ok_or_else(|| SocialError::InvalidRecord {
                    field: "pending request revision".to_owned(),
                    reason: "revision exceeds the safe-integer range".to_owned(),
                })?;
            envelope.updated_at = now.get();
            envelope.deleted_at = None;
            envelope
        } else {
            Envelope::new(event.request_id.as_str(), now.get()).map_err(|reason| {
                SocialError::InvalidRecord {
                    field: "pending request envelope".to_owned(),
                    reason: reason.to_owned(),
                }
            })?
        };
        let pending: PendingRequest =
            PendingRequest::with_policy(envelope, body, Default::default(), &self.registry)
                .map_err(|reason| SocialError::InvalidRecord {
                    field: "pending request".to_owned(),
                    reason: reason.to_owned(),
                })?;
        let mut operations = vec![DeltaOperation::Upsert {
            record: SocialRecord::PendingRequest(pending),
        }];
        if status == super::FriendRequestStatus::Accepted {
            if let Some(outbound) = outbound {
                let mut updated = outbound.clone();
                updated.envelope.rev = next_rev(updated.envelope.rev, "outbound request revision")?;
                updated.envelope.updated_at = now.get();
                updated.body.status = super::FriendRequestStatus::Accepted;
                operations.push(DeltaOperation::Upsert {
                    record: SocialRecord::OutboundRequest(updated),
                });
            }
            // identity is not permission: the edge records friendship and grants no access.
            operations.extend(upsert_edge(
                snapshot,
                &event.from,
                FriendStatus::Accepted,
                if outbound.is_some() {
                    FriendDirection::Outbound
                } else {
                    FriendDirection::Inbound
                },
                now,
                Some(derived_id(&claim, "friend_edge")),
                // a relayed or gossiped request is not proof of who sent the card.
                (event.source == RequestSource::Direct)
                    .then(|| {
                        normalize_contact_card(&ContactCardInput {
                            name: event.introduction.name.clone(),
                            bio: event.introduction.bio.clone(),
                            avatar: None,
                            accent: event.introduction.accent,
                        })
                    })
                    .flatten(),
            )?);
        }
        // only a direct request has a direct way back; relayed outcomes travel through the relay.
        let effects = if event.source == RequestSource::Direct
            && status != super::FriendRequestStatus::Pending
        {
            vec![send_effect(
                &claim,
                0,
                &event.from,
                friend_outcome_body(
                    &snapshot.local_peer,
                    status == super::FriendRequestStatus::Accepted,
                    self.local_profile.as_ref(),
                    event.request_id.as_str(),
                    now.get(),
                    Some(deadline.get()),
                )?,
            )?]
        } else {
            Vec::new()
        };
        Ok(claimed(
            &claim,
            now,
            status.as_str(),
            policy,
            operations,
            effects,
        ))
    }

    fn friend_request_outcome(
        &self,
        caller: &Caller,
        snapshot: &SocialSnapshot,
        event: &FriendRequestOutcomeEvent,
        policy: &EffectiveSocialPolicy,
        now: UnixMillis,
        ids: &DecisionIds,
    ) -> Result<Decision, SocialError> {
        self.require_write(caller, snapshot, policy, now, "friend outcome")?;
        event
            .validate()
            .map_err(|reason| SocialError::InvalidRecord {
                field: "friend request outcome".to_owned(),
                reason: reason.to_owned(),
            })?;
        let claim = claim_ref(
            ids,
            "friend_request_outcome",
            &event.from,
            event.request_id.as_str(),
        )?;
        let drop = |reason: &str| Ok(claimed(&claim, now, reason, policy, Vec::new(), Vec::new()));
        if live_edge(snapshot, &event.from).is_some_and(|edge| edge.status == FriendStatus::Blocked)
        {
            return Ok(claimless(Vec::new()));
        }
        let outbound = snapshot.outbound_requests.iter().find(|request| {
            request.envelope.deleted_at.is_none()
                && request.envelope.id == event.request_id.as_str()
                && request.body.to.key == event.from
                && request.body.status == super::FriendRequestStatus::Pending
                && request.body.expires_at.is_none_or(|expiry| expiry > now)
        });
        let Some(outbound) = outbound else {
            return drop("drop_without_pending_outbound");
        };
        if event.request_deadline.is_some() && outbound.body.expires_at != event.request_deadline {
            return drop("drop_deadline_mismatch");
        }
        let status = match event.outcome {
            super::FriendOutcome::Accepted => super::FriendRequestStatus::Accepted,
            super::FriendOutcome::Rejected => super::FriendRequestStatus::Rejected,
            super::FriendOutcome::Unknown(_) => {
                return drop("ignore_unknown_outcome");
            }
        };
        let mut updated = outbound.clone();
        updated.envelope.rev = next_rev(updated.envelope.rev, "outbound request revision")?;
        updated.envelope.updated_at = now.get();
        let accepted = status == super::FriendRequestStatus::Accepted;
        updated.body.status = status;
        let mut operations = vec![DeltaOperation::Upsert {
            record: SocialRecord::OutboundRequest(updated),
        }];
        if accepted {
            operations.extend(upsert_edge(
                snapshot,
                &event.from,
                FriendStatus::Accepted,
                FriendDirection::Outbound,
                now,
                Some(derived_id(&claim, "friend_edge")),
                event.profile.as_ref().and_then(|profile| {
                    normalize_contact_card(&ContactCardInput {
                        name: profile.name.clone(),
                        bio: profile.bio.clone(),
                        avatar: None,
                        accent: profile.accent,
                    })
                }),
            )?);
        }
        Ok(claimed(
            &claim,
            now,
            event.outcome.as_str(),
            policy,
            operations,
            Vec::new(),
        ))
    }

    fn send_friend_request(
        &self,
        caller: &Caller,
        snapshot: &SocialSnapshot,
        event: &SendFriendRequestEvent,
        policy: &EffectiveSocialPolicy,
        now: UnixMillis,
        ids: &DecisionIds,
    ) -> Result<Decision, SocialError> {
        self.require_write(caller, snapshot, policy, now, "send friend request")?;
        event
            .introduction
            .validate()
            .map_err(|reason| SocialError::InvalidRecord {
                field: "introduction".to_owned(),
                reason: reason.to_owned(),
            })?;
        decide_local::send_friend_request(snapshot, event, policy, now, ids)
    }

    fn block_peer(
        &self,
        caller: &Caller,
        snapshot: &SocialSnapshot,
        peer: &crate::identity::PeerKey,
        policy: &EffectiveSocialPolicy,
        now: UnixMillis,
        ids: &DecisionIds,
    ) -> Result<Decision, SocialError> {
        self.require_write(caller, snapshot, policy, now, "block peer")?;
        decide_local::block_peer(snapshot, peer, now, ids)
    }

    fn unblock_peer(
        &self,
        caller: &Caller,
        snapshot: &SocialSnapshot,
        peer: &crate::identity::PeerKey,
        policy: &EffectiveSocialPolicy,
        now: UnixMillis,
    ) -> Result<Decision, SocialError> {
        self.require_write(caller, snapshot, policy, now, "unblock peer")?;
        decide_local::unblock_peer(snapshot, peer, now)
    }

    fn remove_friend(
        &self,
        caller: &Caller,
        snapshot: &SocialSnapshot,
        peer: &crate::identity::PeerKey,
        policy: &EffectiveSocialPolicy,
        now: UnixMillis,
    ) -> Result<Decision, SocialError> {
        self.require_write(caller, snapshot, policy, now, "remove friend")?;
        decide_local::remove_friend(snapshot, peer, now)
    }

    fn prune_expired(
        &self,
        caller: &Caller,
        snapshot: &SocialSnapshot,
        policy: &EffectiveSocialPolicy,
        now: UnixMillis,
    ) -> Result<Decision, SocialError> {
        self.require_write(caller, snapshot, policy, now, "prune expired")?;
        decide_local::prune_expired(snapshot, now)
    }
}
