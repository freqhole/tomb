//! shared helpers for the social decisions: claims, derived ids, send effects and revisions.

use serde_json::{json, Value};

use crate::identity::PeerKey;

use super::super::{
    Decision, DecisionClaim, DecisionIds, DeltaOperation, Effect, EffectId, EffectiveSocialPolicy,
    RecordId, SocialDelta, SocialError, UnixMillis, MAX_UNIX_MILLIS,
};
use super::decision::{claim_id_lookup_key, lock_target_for};

pub(in crate::social) fn invalid(field: &str, reason: impl Into<String>) -> SocialError {
    SocialError::InvalidRecord {
        field: field.to_owned(),
        reason: reason.into(),
    }
}

/// the claim a decision takes first: its stable id and the lock target it contends for.
pub(in crate::social) struct ClaimRef {
    pub id: RecordId,
    pub target: String,
}

/// looks up the host-supplied stable claim id for one (event kind, peer, request) lock target;
/// a host that gave none is refused, as in the ts engine.
pub(in crate::social) fn claim_ref(
    ids: &DecisionIds,
    event_kind: &str,
    peer: &PeerKey,
    request_id: &str,
) -> Result<ClaimRef, SocialError> {
    ids.validate()
        .map_err(|reason| invalid("decision_ids", reason))?;
    let target = lock_target_for(peer, request_id, event_kind)
        .map_err(|reason| invalid("claim.target", reason))?;
    let key = claim_id_lookup_key(&ids.event_key, event_kind, &target);
    let id = ids.values.get(&key).cloned().ok_or_else(|| {
        invalid(
            "decision_ids.values",
            format!("missing stable claim id: {key}"),
        )
    })?;
    Ok(ClaimRef {
        id: RecordId::new(id).map_err(|reason| invalid("claim.id", reason))?,
        target,
    })
}

/// a decision with no claim: its effect is derived from stored state, so a replay changes nothing.
pub(in crate::social) fn claimless(operations: Vec<DeltaOperation>) -> Decision {
    Decision {
        delta: SocialDelta {
            operations,
            claim: None,
            rate_windows: Vec::new(),
            policy_trace: Vec::new(),
        },
        effects: Vec::new(),
    }
}

pub(in crate::social) fn claimed(
    claim: &ClaimRef,
    now: UnixMillis,
    decision: &str,
    policy: &EffectiveSocialPolicy,
    operations: Vec<DeltaOperation>,
    effects: Vec<Effect>,
) -> Decision {
    Decision {
        delta: SocialDelta {
            operations,
            claim: Some(DecisionClaim {
                id: claim.id.clone(),
                target: claim.target.clone(),
                decision: decision.to_owned(),
                decided_at: now,
            }),
            rate_windows: Vec::new(),
            policy_trace: policy.trace.clone(),
        },
        effects,
    }
}

/// ids for records and effects created by a claimed decision derive from its claim id.
pub(in crate::social) fn derived_id(claim: &ClaimRef, part: &str) -> String {
    format!("{}/{part}", claim.id.as_str())
}

/// a best-effort, idempotent send to a peer; the receiver dedupes by request id and claim.
pub(in crate::social) fn send_effect(
    claim: &ClaimRef,
    index: usize,
    to: &PeerKey,
    message: Value,
) -> Result<Effect, SocialError> {
    let to = to
        .canonical_text()
        .map_err(|_| invalid("effect.to", "invalid peer"))?;
    Ok(Effect {
        id: EffectId::new(derived_id(claim, &format!("effect/{index}")))
            .map_err(|reason| invalid("effect.id", reason))?,
        kind: json!({ "type": "send", "to": to, "message": message }),
    })
}

pub(in crate::social) fn next_rev(rev: u64, field: &str) -> Result<u64, SocialError> {
    rev.checked_add(1)
        .filter(|rev| *rev <= MAX_UNIX_MILLIS as u64)
        .ok_or_else(|| invalid(field, "revision exceeds the safe-integer range"))
}
