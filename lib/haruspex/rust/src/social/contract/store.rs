//! persisted social record operations shared by memory and SQLite adapters.

use std::collections::BTreeMap;

use serde_json::Value;

use super::{
    DeltaOperation, PeerKey, RateWindow, RecordId, SocialRecord, SocialRecordKind, SocialScope,
    SocialSnapshot, SocialStoreError, UnixMillis,
};
use super::super::SocialPolicy;

pub(crate) type RecordMap = BTreeMap<(String, String), SocialRecord>;

pub(crate) fn snapshot_from(
    local_peer: PeerKey,
    records: &RecordMap,
    rate_windows: &BTreeMap<String, RateWindow>,
    scope: &SocialScope,
) -> SocialSnapshot {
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
        if !matches!(record, SocialRecord::SocialPolicy(_)) && !record.peer_matches(&scope.peers) {
            continue;
        }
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
    snapshot.edges.sort_by(|left, right| left.record_id.cmp(&right.record_id));
    snapshot.pending_requests.sort_by(|left, right| left.envelope.id.cmp(&right.envelope.id));
    snapshot.outbound_requests.sort_by(|left, right| left.envelope.id.cmp(&right.envelope.id));
    snapshot.relayed_requests.sort_by(|left, right| left.envelope.id.cmp(&right.envelope.id));
    snapshot.relayed_outcomes.sort_by(|left, right| left.envelope.id.cmp(&right.envelope.id));
    snapshot.relay_items.sort_by(|left, right| left.envelope.id.cmp(&right.envelope.id));
    snapshot.app_grants.sort_by(|left, right| left.envelope.id.cmp(&right.envelope.id));
    snapshot
}

pub(crate) fn upsert(
    records: &mut RecordMap,
    record: SocialRecord,
) -> Result<bool, SocialStoreError> {
    record.validate().map_err(|reason| SocialStoreError::CorruptRecord {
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

pub(crate) fn apply_tombstone(
    records: &mut RecordMap,
    record_kind: SocialRecordKind,
    id: RecordId,
    expected_rev: u64,
    deleted_at: UnixMillis,
) -> Result<bool, SocialStoreError> {
    if expected_rev > super::MAX_UNIX_MILLIS as u64 {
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
    record.set_tombstone(expected_rev, deleted_at).map_err(|reason| {
        SocialStoreError::CorruptRecord {
            record_id: id.as_str().to_owned(),
            reason: reason.to_owned(),
        }
    })?;
    Ok(true)
}

pub(crate) fn rate_windows_map(
    windows: impl IntoIterator<Item = RateWindow>,
) -> Result<BTreeMap<String, RateWindow>, SocialStoreError> {
    let mut result = BTreeMap::new();
    for window in windows {
        window.validate().map_err(|reason| SocialStoreError::CorruptRecord {
            record_id: format!("{:?}", window.peer),
            reason: reason.to_owned(),
        })?;
        if window.attempts.len() > 5
            || window.attempts.windows(2).any(|pair| pair[0] > pair[1])
        {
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
