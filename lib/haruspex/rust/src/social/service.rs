//! social service decisions with authorization-critical caller context.

use crate::record::{Envelope, ExtRegistry};

use super::{
    authorize, AuthorizationDecision, Caller, EffectiveSocialPolicy, IncomingFriendRequest,
    AppGrantBody, Decision, DecisionClaim, DecisionIds, FriendRequestOutcomeEvent,
    DeltaOperation, PendingRequest, PendingRequestBody, RequestSource, Scope,
    SocialError, SocialRecord, SocialSnapshot, SocialStoreError, UnixMillis, Verb,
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
}

#[derive(Debug, Clone)]
pub struct SocialServiceImpl {
    grants: Vec<AppGrantBody>,
    registry: ExtRegistry,
}

impl Default for SocialServiceImpl {
    fn default() -> Self {
        Self::new(Vec::new(), ExtRegistry::standard())
    }
}

impl SocialServiceImpl {
    pub fn new(grants: Vec<AppGrantBody>, registry: ExtRegistry) -> Self {
        Self { grants, registry }
    }
}

impl SocialServiceImpl {
    fn can_read_write(
        &self,
        caller: &Caller,
        verb: Verb,
        policy: &EffectiveSocialPolicy,
        snapshot: &SocialSnapshot,
        now: UnixMillis,
    ) -> Result<bool, SocialError> {
        let grants = if snapshot.app_grants.is_empty() {
            self.grants.clone()
        } else {
            crate::social::grants_from_records_with_policy(
                &snapshot.app_grants,
                Default::default(),
                &self.registry,
            )
            .map_err(|reason| SocialError::InvalidRecord {
                field: "app grant records".to_owned(),
                reason,
            })?
        };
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
        if !self.can_read_write(caller, Verb::Write, policy, snapshot, now)? {
            return Err(SocialStoreError::Unavailable {
                operation: "incoming friend request authorization denied".to_owned(),
            }
            .into());
        }
        if snapshot.edges.iter().any(|edge| {
            edge.peer_key.as_ref() == Some(&event.from)
                && edge.status == crate::friend::FriendStatus::Blocked
        }) {
            return Err(SocialError::NotYetImplemented {
                operation: "blocked_peer_dropped".to_owned(),
            });
        }
        match event.source {
            RequestSource::Relayed if policy.accept.relayed_requests == super::IndirectRequestMode::Drop => {
                return Err(SocialError::NotYetImplemented {
                    operation: "indirect_request_dropped".to_owned(),
                });
            }
            RequestSource::Gossip if policy.accept.gossip_invites == super::IndirectRequestMode::Drop => {
                return Err(SocialError::NotYetImplemented {
                    operation: "gossip_request_dropped".to_owned(),
                });
            }
            _ => {}
        }
        let target = format!("social/request/{}", event.request_id.as_str());
        let claim_id = ids.values.get(&target).cloned().unwrap_or_else(|| {
            format!("{}:{}", ids.event_key, target)
        });
            let accepted_pending_outbound = snapshot.outbound_requests.iter().any(|request| {
                request.body.to.key == event.from
                    && request.body.status == super::FriendRequestStatus::Pending
            });
            let status = if accepted_pending_outbound {
                super::FriendRequestStatus::Accepted
            } else {
                super::FriendRequestStatus::Pending
            };
            let body: PendingRequestBody = serde_json::from_value(serde_json::json!({
            "request_id": event.request_id.as_str(),
            "from": event.from,
            "received_at": now,
            "status": status.as_str(),
            "relayed_by": event.relayed_by,
            "expires_at": event.expires_at,
            "message": event.introduction.message,
            "via": event.introduction.via,
            "vouched_by": event.introduction.vouched_by
        }))
        .map_err(|reason| SocialError::InvalidRecord {
            field: "incoming friend request".to_owned(),
            reason: reason.to_string(),
        })?;
        let envelope = Envelope::new(event.request_id.as_str(), 1).map_err(|reason| {
            SocialError::InvalidRecord {
                field: "pending request envelope".to_owned(),
                reason: reason.to_owned(),
            }
        })?;
        let pending: PendingRequest =
            PendingRequest::with_policy(envelope, body, Default::default(), &self.registry)
                .map_err(|reason| SocialError::InvalidRecord {
                    field: "pending request".to_owned(),
                    reason: reason.to_owned(),
                })?;
        Ok(Decision {
            delta: super::SocialDelta {
                operations: vec![DeltaOperation::Upsert {
                    record: SocialRecord::PendingRequest(pending),
                }],
                claim: Some(DecisionClaim {
                    id: super::RecordId::new(claim_id).map_err(|reason| {
                        SocialError::InvalidRecord {
                            field: "claim.id".to_owned(),
                            reason: reason.to_owned(),
                        }
                    })?,
                    target,
                    decision: "pending".to_owned(),
                    decided_at: now,
                }),
                rate_windows: Vec::new(),
                policy_trace: policy.trace.clone(),
            },
            effects: Vec::new(),
        })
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
        if !self.can_read_write(caller, Verb::Write, policy, snapshot, now)? {
            return Err(SocialStoreError::Unavailable {
                operation: "friend outcome authorization denied".to_owned(),
            }
            .into());
        }
        let target = format!("social/request/{}", event.request_id.as_str());
        let claim_id = ids.values.get(&target).cloned().unwrap_or_else(|| {
            format!("{}:{}", ids.event_key, target)
        });
        let mut operations = Vec::new();
        if let Some(outbound) = snapshot.outbound_requests.iter().find(|request| {
            request.body.to.key == event.from
                && request.body.status == super::FriendRequestStatus::Pending
        }) {
            let mut updated = outbound.clone();
            updated.envelope.rev = updated.envelope.rev.saturating_add(1);
            updated.envelope.updated_at = now.get();
            updated.body.status = match event.outcome {
                super::FriendOutcome::Accepted => super::FriendRequestStatus::Accepted,
                super::FriendOutcome::Rejected => super::FriendRequestStatus::Rejected,
                _ => super::FriendRequestStatus::Pending,
            };
            operations.push(DeltaOperation::Upsert {
                record: SocialRecord::OutboundRequest(updated),
            });
        }
        Ok(Decision {
            delta: super::SocialDelta {
                operations,
                claim: Some(DecisionClaim {
                    id: super::RecordId::new(claim_id).map_err(|reason| {
                        SocialError::InvalidRecord {
                            field: "claim.id".to_owned(),
                            reason: reason.to_owned(),
                        }
                    })?,
                    target,
                    decision: event.outcome.as_str().to_owned(),
                    decided_at: now,
                }),
                rate_windows: Vec::new(),
                policy_trace: policy.trace.clone(),
            },
            effects: Vec::new(),
        })
    }
}
