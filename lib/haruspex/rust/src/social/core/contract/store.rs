//! persisted social record operations shared by memory and SQLite adapters.

use std::collections::BTreeMap;

use super::super::super::SocialPolicy;
use super::{
    OpaqueSocialRecord, PeerKey, RateWindow, RecordId, SocialRecord, SocialRecordKind, SocialScope,
    SocialSnapshot, SocialStoreError, UnixMillis,
};
use crate::record::{is_supported_record_version, RecordLimits, SUPPORTED_RECORD_V};

pub(crate) type RecordMap = BTreeMap<(String, String), SocialRecord>;

/// a build must not read or rewrite a typed record whose `v` is above what it supports; records
/// of unknown kinds are opaque and are kept exactly as they are.
pub(crate) fn ensure_supported(record: &SocialRecord) -> Result<(), SocialStoreError> {
    if matches!(record, SocialRecord::Unknown { .. })
        || is_supported_record_version(record.version())
    {
        return Ok(());
    }
    Err(SocialStoreError::UnsupportedVersion {
        record_id: record.id().to_owned(),
        found: record.version(),
        supported: SUPPORTED_RECORD_V,
    })
}

/// the exact `record_json` text an adapter persists for a record.
pub(crate) fn record_json(record: &SocialRecord) -> Result<String, SocialStoreError> {
    let corrupt = |reason: String| SocialStoreError::CorruptRecord {
        record_id: record.id().to_owned(),
        reason,
    };
    match record {
        SocialRecord::Unknown { .. } => OpaqueSocialRecord::from_social_record(record)
            .ok_or_else(|| corrupt("invalid opaque social record".to_owned()))?
            .to_wire_json()
            .map_err(|error| corrupt(error.to_string())),
        _ => serde_json::to_string(record).map_err(|error| corrupt(error.to_string())),
    }
}

fn opaque_kind(kind: &str) -> Result<String, SocialStoreError> {
    if kind.is_empty() || !matches!(SocialRecordKind::parse(kind), SocialRecordKind::Unknown(_)) {
        return Err(SocialStoreError::CorruptRecord {
            record_id: kind.to_owned(),
            reason: "opaque record kind must be nonempty and unregistered".to_owned(),
        });
    }
    Ok(kind.to_owned())
}

fn opaque_from_record(
    record: &SocialRecord,
    kind: &str,
    id: &RecordId,
    limits: RecordLimits,
) -> Result<OpaqueSocialRecord, SocialStoreError> {
    let opaque = OpaqueSocialRecord::from_social_record(record).ok_or_else(|| {
        SocialStoreError::CorruptRecord {
            record_id: id.as_str().to_owned(),
            reason: "opaque record key contains a typed social record".to_owned(),
        }
    })?;
    if opaque.record_kind != kind || opaque.id != *id {
        return Err(SocialStoreError::CorruptRecord {
            record_id: id.as_str().to_owned(),
            reason: "opaque record payload does not match its storage key".to_owned(),
        });
    }
    opaque
        .validate_with_limits(limits)
        .map_err(|reason| SocialStoreError::CorruptRecord {
            record_id: id.as_str().to_owned(),
            reason: reason.to_owned(),
        })?;
    Ok(opaque)
}

pub(crate) fn load_opaque(
    records: &RecordMap,
    kind: &str,
    id: &RecordId,
    limits: RecordLimits,
) -> Result<Option<OpaqueSocialRecord>, SocialStoreError> {
    let kind = opaque_kind(kind)?;
    let Some(record) = records.get(&(kind.clone(), id.as_str().to_owned())) else {
        return Ok(None);
    };
    opaque_from_record(record, &kind, id, limits).map(Some)
}

pub(crate) fn list_opaque(
    records: &RecordMap,
    kind: &str,
    limits: RecordLimits,
) -> Result<Vec<OpaqueSocialRecord>, SocialStoreError> {
    let kind = opaque_kind(kind)?;
    records
        .iter()
        .filter(|((record_kind, _), _)| record_kind == &kind)
        .map(|(_, record)| {
            let id = RecordId::new(record.id().to_owned()).map_err(|reason| {
                SocialStoreError::CorruptRecord {
                    record_id: record.id().to_owned(),
                    reason: reason.to_owned(),
                }
            })?;
            opaque_from_record(record, &kind, &id, limits)
        })
        .collect()
}

pub(crate) fn compare_exchange_opaque(
    records: &mut RecordMap,
    kind: &str,
    id: &RecordId,
    expected_revision: Option<u64>,
    next: OpaqueSocialRecord,
    limits: RecordLimits,
) -> Result<(), SocialStoreError> {
    let kind = opaque_kind(kind)?;
    if next.record_kind != kind || next.id != *id {
        return Err(SocialStoreError::CorruptRecord {
            record_id: id.as_str().to_owned(),
            reason: "opaque record payload does not match its requested key".to_owned(),
        });
    }
    next.validate_with_limits(limits)
        .map_err(|reason| SocialStoreError::CorruptRecord {
            record_id: id.as_str().to_owned(),
            reason: reason.to_owned(),
        })?;
    let key = (kind.clone(), id.as_str().to_owned());
    let existing = records.get(&key);
    match (expected_revision, existing) {
        (None, None) => {}
        (None, Some(_)) => {
            return Err(SocialStoreError::Conflict {
                record_id: id.as_str().to_owned(),
            });
        }
        (Some(expected), Some(record)) if record.revision() == expected => {
            if expected >= super::super::super::MAX_UNIX_MILLIS as u64 {
                return Err(SocialStoreError::CorruptRecord {
                    record_id: id.as_str().to_owned(),
                    reason: "opaque record revision would overflow".to_owned(),
                });
            }
            if next.revision != expected + 1 {
                return Err(SocialStoreError::Conflict {
                    record_id: id.as_str().to_owned(),
                });
            }
        }
        (Some(_), _) => {
            return Err(SocialStoreError::Conflict {
                record_id: id.as_str().to_owned(),
            });
        }
    }
    records.insert(key, next.into_social_record());
    Ok(())
}

pub(crate) fn snapshot_from(
    local_peer: PeerKey,
    records: &RecordMap,
    rate_windows: &BTreeMap<String, RateWindow>,
    scope: &SocialScope,
) -> Result<SocialSnapshot, SocialStoreError> {
    let mut snapshot = SocialSnapshot {
        local_peer,
        policy: SocialPolicy::default(),
        edges: Vec::new(),
        pending_requests: Vec::new(),
        outbound_requests: Vec::new(),
        relayed_requests: Vec::new(),
        relayed_outcomes: Vec::new(),
        rate_windows: Vec::new(),
        relay_items: Vec::new(),
        app_grants: Vec::new(),
        group_memberships: None,
    };
    for (key, record) in records {
        if !matches!(record, SocialRecord::SocialPolicy(_))
            && !scope.record_kinds.iter().any(|kind| kind.as_str() == key.0)
        {
            continue;
        }
        if !matches!(
            record,
            SocialRecord::SocialPolicy(_) | SocialRecord::AppGrant(_)
        ) && !record.peer_matches(&scope.peers)
        {
            continue;
        }
        ensure_supported(record)?;
        match record {
            SocialRecord::FriendEdge(value) => snapshot.edges.push(value.clone()),
            SocialRecord::PendingRequest(value) => snapshot.pending_requests.push(value.clone()),
            SocialRecord::OutboundRequest(value) => snapshot.outbound_requests.push(value.clone()),
            SocialRecord::RelayedRequest(value) => snapshot.relayed_requests.push(value.clone()),
            SocialRecord::RelayedOutcome(value) => snapshot.relayed_outcomes.push(value.clone()),
            SocialRecord::RelayQueueItem(value) => snapshot.relay_items.push(value.clone()),
            SocialRecord::AppGrant(value) => snapshot.app_grants.push(value.clone()),
            SocialRecord::SocialPolicy(value) if value.envelope.deleted_at.is_none() => {
                snapshot.policy = value.clone()
            }
            SocialRecord::Unknown { .. } | SocialRecord::SocialPolicy(_) => {}
        }
    }
    for peer in &scope.peers {
        if let Ok(key) = peer.canonical_text() {
            if let Some(window) = rate_windows.get(&key) {
                snapshot.rate_windows.push(window.clone());
            }
        }
    }
    snapshot
        .edges
        .sort_by(|left, right| left.record_id.cmp(&right.record_id));
    snapshot
        .pending_requests
        .sort_by(|left, right| left.envelope.id.cmp(&right.envelope.id));
    snapshot
        .outbound_requests
        .sort_by(|left, right| left.envelope.id.cmp(&right.envelope.id));
    snapshot
        .relayed_requests
        .sort_by(|left, right| left.envelope.id.cmp(&right.envelope.id));
    snapshot
        .relayed_outcomes
        .sort_by(|left, right| left.envelope.id.cmp(&right.envelope.id));
    snapshot
        .relay_items
        .sort_by(|left, right| left.envelope.id.cmp(&right.envelope.id));
    snapshot
        .app_grants
        .sort_by(|left, right| left.envelope.id.cmp(&right.envelope.id));
    Ok(snapshot)
}

/// the write path: refuses a record above the supported version, and refuses to replace a stored
/// record that is above it.
pub(crate) fn upsert(
    records: &mut RecordMap,
    record: SocialRecord,
) -> Result<bool, SocialStoreError> {
    ensure_supported(&record)?;
    let key = (record.kind().as_str().to_owned(), record.id().to_owned());
    if let Some(existing) = records.get(&key) {
        ensure_supported(existing)?;
    }
    insert_validated(records, record)
}

fn insert_validated(
    records: &mut RecordMap,
    record: SocialRecord,
) -> Result<bool, SocialStoreError> {
    record
        .validate()
        .map_err(|reason| SocialStoreError::CorruptRecord {
            record_id: record.id().to_owned(),
            reason: reason.to_owned(),
        })?;
    serde_json::to_value(&record).map_err(|error| SocialStoreError::CorruptRecord {
        record_id: record.id().to_owned(),
        reason: error.to_string(),
    })?;
    let key = (record.kind().as_str().to_owned(), record.id().to_owned());
    if let Some(existing) = records.get(&key) {
        if existing == &record {
            return Ok(false);
        }
        if record.revision() <= existing.revision() {
            return Err(SocialStoreError::Conflict {
                record_id: record.id().to_owned(),
            });
        }
    }
    records.insert(key, record);
    Ok(true)
}

pub(crate) fn upsert_loaded(
    records: &mut RecordMap,
    record: SocialRecord,
) -> Result<bool, SocialStoreError> {
    let SocialRecord::Unknown { .. } = &record else {
        return insert_validated(records, record);
    };
    let opaque = OpaqueSocialRecord::from_social_record(&record).ok_or_else(|| {
        SocialStoreError::CorruptRecord {
            record_id: record.id().to_owned(),
            reason: "invalid opaque social record".to_owned(),
        }
    })?;
    opaque
        .validate_envelope()
        .map_err(|reason| SocialStoreError::CorruptRecord {
            record_id: record.id().to_owned(),
            reason: reason.to_owned(),
        })?;
    let key = (record.kind().as_str().to_owned(), record.id().to_owned());
    if let Some(existing) = records.get(&key) {
        if existing == &record {
            return Ok(false);
        }
        if record.revision() <= existing.revision() {
            return Err(SocialStoreError::Conflict {
                record_id: record.id().to_owned(),
            });
        }
    }
    records.insert(key, record);
    Ok(true)
}

pub(crate) fn apply_tombstone(
    records: &mut RecordMap,
    record_kind: SocialRecordKind,
    id: RecordId,
    expected_rev: u64,
    deleted_at: UnixMillis,
) -> Result<bool, SocialStoreError> {
    if expected_rev > super::super::super::MAX_UNIX_MILLIS as u64 {
        return Err(SocialStoreError::CorruptRecord {
            record_id: id.as_str().to_owned(),
            reason: "expected revision is outside the safe-integer range".to_owned(),
        });
    }
    let key = (record_kind.as_str().to_owned(), id.as_str().to_owned());
    let Some(record) = records.get_mut(&key) else {
        return Err(SocialStoreError::Conflict {
            record_id: id.as_str().to_owned(),
        });
    };
    if record.revision() != expected_rev {
        return Err(SocialStoreError::Conflict {
            record_id: id.as_str().to_owned(),
        });
    }
    ensure_supported(record)?;
    record
        .set_tombstone(expected_rev, deleted_at)
        .map_err(|reason| SocialStoreError::CorruptRecord {
            record_id: id.as_str().to_owned(),
            reason: reason.to_owned(),
        })?;
    Ok(true)
}

pub(crate) fn rate_windows_map(
    windows: impl IntoIterator<Item = RateWindow>,
) -> Result<BTreeMap<String, RateWindow>, SocialStoreError> {
    let mut result = BTreeMap::new();
    for window in windows {
        window
            .validate()
            .map_err(|reason| SocialStoreError::CorruptRecord {
                record_id: format!("{:?}", window.peer),
                reason: reason.to_owned(),
            })?;
        if window.attempts.len() > 5 || window.attempts.windows(2).any(|pair| pair[0] > pair[1]) {
            return Err(SocialStoreError::CorruptRecord {
                record_id: format!("{:?}", window.peer),
                reason: "rate window must be ordered and contain at most five attempts".to_owned(),
            });
        }
        let key = window.peer.canonical_text().expect("validated peer key");
        if result.contains_key(&key) {
            return Err(SocialStoreError::CorruptRecord {
                record_id: key,
                reason: "duplicate rate window for peer".to_owned(),
            });
        }
        result.insert(key, window);
    }
    Ok(result)
}
