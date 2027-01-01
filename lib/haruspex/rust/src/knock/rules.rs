//! shared validation for knock adapters.

use super::{KnockDecision, KnockDirection, KnockRecord, KnockScope, KnockStatus};
use crate::error::StoreError;

pub(super) const DEFAULT_RETRY_SECONDS: i64 = 86_400;

pub(super) fn retry_seconds(hours: u32) -> Result<i64, StoreError> {
    if !(1..=720).contains(&hours) {
        return Err(StoreError::Conflict(
            "invalid knock retry policy".to_string(),
        ));
    }
    Ok(i64::from(hours) * 3600)
}

pub(super) fn validate_interval(seconds: i64) -> Result<(), StoreError> {
    if seconds < 0 {
        return Err(StoreError::Conflict(
            "knock retry interval cannot be negative".to_string(),
        ));
    }
    Ok(())
}

pub(super) fn retry_ready(now: i64, denied_at: i64, interval: i64) -> bool {
    now >= denied_at.saturating_add(interval)
}

pub(super) fn same_request(
    record: &KnockRecord,
    node_id: &str,
    direction: KnockDirection,
    scope: &KnockScope,
) -> bool {
    record.node_id == node_id && record.direction == direction && &record.scope == scope
}

pub(super) fn validate_merge(record: &KnockRecord) -> Result<(), StoreError> {
    if record.node_id.is_empty() {
        return Err(StoreError::Conflict(
            "knock merge record requires a node id".to_string(),
        ));
    }
    if record.direction != KnockDirection::Inbound
        || record.status != KnockStatus::Pending
        || record.processed_at.is_some()
        || record.processed_by.is_some()
        || !record.decisions.is_empty()
    {
        return Err(StoreError::Conflict(
            "only unprocessed inbound pending knocks can be merged".to_string(),
        ));
    }
    Ok(())
}

pub(super) fn validate_claim(decision: &KnockDecision) -> Result<(), StoreError> {
    if decision.outcome != KnockStatus::Accepted || decision.granted_role.is_some() {
        return Err(StoreError::Conflict(
            "claims require an accepted decision without an initial role".to_string(),
        ));
    }
    Ok(())
}

pub(super) fn validate_rejection(decision: &KnockDecision) -> Result<(), StoreError> {
    if decision.outcome != KnockStatus::Denied || decision.granted_role.is_some() {
        return Err(StoreError::Conflict(
            "rejection requires a denied decision without a granted role".to_string(),
        ));
    }
    Ok(())
}

pub(super) fn unprocessed_inbound(
    direction: &str,
    status: &str,
    processed_at: Option<i64>,
    processed_by: Option<&str>,
) -> bool {
    direction == KnockDirection::Inbound.as_str()
        && status == KnockStatus::Pending.as_str()
        && processed_at.is_none()
        && processed_by.is_none()
}

pub(super) fn validate_outbound_decision(
    status: &str,
    processed_at: Option<i64>,
    processed_by: Option<&str>,
    decision: &KnockDecision,
) -> Result<(), StoreError> {
    if status != KnockStatus::Pending.as_str()
        || processed_at.is_some()
        || processed_by.is_some()
        || decision.outcome == KnockStatus::Pending
    {
        return Err(StoreError::Conflict(
            "knock already processed or decision is invalid".to_string(),
        ));
    }
    if decision.outcome == KnockStatus::Denied && decision.granted_role.is_some() {
        return Err(StoreError::Conflict(
            "denied decisions cannot grant a role".to_string(),
        ));
    }
    Ok(())
}
