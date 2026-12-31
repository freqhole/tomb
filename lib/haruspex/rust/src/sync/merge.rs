use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::hlc::{parse_hlc, MAX_CLOCK_SKEW_MS, MAX_WIRE_COUNTER};
use super::labels;
use super::messages::{
    opaque_sync_kind, DEVICE_APPEARANCE, GROUP_KIND, JOINED_APP_KIND, MEMBERSHIP_KIND,
};
use crate::record::Envelope;

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct SyncRecord {
    pub kind: String,
    pub record: SyncBody,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct SyncBody {
    #[serde(flatten)]
    pub envelope: Envelope,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub field_hlc: BTreeMap<String, String>,
    #[serde(flatten)]
    pub fields: BTreeMap<String, Value>,
}

#[derive(Debug, PartialEq)]
pub enum MergeResult {
    Keep,
    Ignore {
        ahead: Option<u64>,
    },
    Take(SyncRecord),
    Merge(SyncRecord),
    Restamp(SyncRecord),
    /// a friend edge whose labels merged one by one. `restamp` asks the caller to store it as a new
    /// write (the newer record's clock would hide what this side adds); `dropped` counts tags past the
    /// per-friend bound, which the caller reports.
    Labels {
        record: SyncRecord,
        restamp: bool,
        dropped: usize,
    },
}

pub fn merge_record(local: Option<&SyncRecord>, remote: &SyncRecord, now: u64) -> MergeResult {
    let invalid = MergeResult::Ignore { ahead: None };
    let fields: &[&str] = match remote.kind.as_str() {
        "own_profile" => &["name", "bio", "accent", "avatar", "status", "mutuals_key"],
        "peer_settings" => &["audience", "relay_use", "requests", "notification_policy"],
        "chat_mute" => &["muted"],
        "chat_clear" => &["at"],
        DEVICE_APPEARANCE => &["label", "icon", "app"],
        "friend_edge" | "pending_request" | "outbound_request" | "device_activity"
        | "chat_read" | "ignored_identity" | "inbox_entry_state" | JOINED_APP_KIND | GROUP_KIND
        | MEMBERSHIP_KIND => &[],
        _ => return invalid,
    };
    let incoming = &remote.record;
    let env = &incoming.envelope;
    if env.v != 1
        || local.is_some_and(|row| row.kind != remote.kind || row.record.envelope.id != env.id)
    {
        return invalid;
    }
    let wall = match parse_hlc(&env.hlc) {
        Some((wall, counter, origin))
            if counter <= MAX_WIRE_COUNTER && Some(&origin) == env.origin.as_ref() =>
        {
            wall
        }
        None if env.hlc.is_empty() && env.origin.is_none() => 0,
        _ => return invalid,
    };
    for (field, stamp) in &incoming.field_hlc {
        if parse_hlc(stamp).is_none_or(|(_, counter, _)| counter > MAX_WIRE_COUNTER)
            || *stamp > env.hlc
            || !incoming.fields.contains_key(field)
        {
            return invalid;
        }
    }
    if remote.kind == "friend_edge" && !labels::sound(incoming) {
        return invalid;
    }
    let ahead = wall.saturating_sub(now);
    if ahead > MAX_CLOCK_SKEW_MS {
        return MergeResult::Ignore { ahead: Some(ahead) };
    }
    let Some(local) = local else {
        return MergeResult::Take(remote.clone());
    };
    let held = &local.record;
    let newer = env.hlc > held.envelope.hlc;
    if opaque_sync_kind(&remote.kind) {
        // the opaque store's CAS revision belongs to the device, not the shared write.
        return if newer {
            MergeResult::Take(remote.clone())
        } else {
            MergeResult::Keep
        };
    }
    let rev = env.rev.max(held.envelope.rev);
    if remote.kind == "ignored_identity" && env.updated_at != held.envelope.updated_at {
        // expiry advances the HLC, but cannot erase a newer ignore.
        let incoming_wins = env.updated_at > held.envelope.updated_at;
        if !incoming_wins && env.hlc <= held.envelope.hlc {
            return MergeResult::Keep;
        }
        let (winner, loser) = if incoming_wins {
            (remote, local)
        } else {
            (local, remote)
        };
        let mut next = winner.clone();
        next.record.envelope.rev = rev;
        return if next.record.envelope.hlc < loser.record.envelope.hlc {
            MergeResult::Restamp(next)
        } else {
            MergeResult::Merge(next)
        };
    }
    if remote.kind == "friend_edge"
        && env.hlc != held.envelope.hlc
        && !env.is_deleted()
        && !held.envelope.is_deleted()
    {
        let winner = if newer { incoming } else { held };
        let (merged, dropped) = labels::merge(held, incoming, newer);
        if !labels::same(winner, &merged) {
            let mut record = SyncRecord {
                kind: local.kind.clone(),
                record: winner.clone(),
            };
            merged.apply(&mut record.record);
            record.record.envelope.rev = rev;
            return MergeResult::Labels {
                record,
                restamp: newer,
                dropped,
            };
        }
    }
    if fields.is_empty() || env.is_deleted() || held.envelope.is_deleted() {
        if !newer {
            if rev == held.envelope.rev || env.hlc == held.envelope.hlc {
                return MergeResult::Keep;
            }
            let mut next = local.clone();
            next.record.envelope.rev = rev;
            return MergeResult::Merge(next);
        }
        let mut next = remote.clone();
        next.record.envelope.rev = rev;
        return MergeResult::Take(next);
    }
    let mut next = local.clone();
    for (field, clock) in &incoming.field_hlc {
        if clock.as_str() > held.field_hlc.get(field).map_or("", String::as_str) {
            next.record.field_hlc.insert(field.clone(), clock.clone());
            next.record
                .fields
                .insert(field.clone(), incoming.fields[field].clone());
        }
    }
    if !newer
        && next.record.field_hlc == held.field_hlc
        && (rev == held.envelope.rev || env.hlc == held.envelope.hlc)
    {
        return MergeResult::Keep;
    }
    if newer {
        next.record.envelope = env.clone();
    }
    next.record.envelope.rev = rev;
    MergeResult::Merge(next)
}
