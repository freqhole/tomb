use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::hlc::{parse_hlc, MAX_CLOCK_SKEW_MS, MAX_WIRE_COUNTER};
use super::labels;
use super::messages::{
    opaque_sync_kind, BACKUP_MAINTENANCE_KIND, DEVICE_APPEARANCE, GROUP_KIND, JOINED_APP_KIND,
    MEMBERSHIP_KIND,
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

/// the most app copies the backup maintenance record holds, switched-off ones included.
pub(crate) const MAX_BACKUP_COPIES: usize = 24;

/// the backup maintenance record's rule: a higher generation wins; at the same
/// generation a null maintenance (the sticky revocation) wins; otherwise the newer write. the
/// app copies merge one by one whatever the generation: the later on/off change (`switched_at`)
/// wins, an off wins a tie, and a copy only one side lists is kept, so a stale device's older
/// "on" never brings back a copy switched off elsewhere. a placement keeps the higher sequence
/// either side spent and the later saved copy's fields. returns whether the incoming side won,
/// with the merged value.
pub(crate) fn merge_backup_maintenance(
    held: &Value,
    incoming: &Value,
    incoming_newer: bool,
) -> (bool, Value) {
    let generation = |value: &Value| value["generation"].as_u64().unwrap_or(0);
    let mut take = match generation(incoming).cmp(&generation(held)) {
        std::cmp::Ordering::Greater => true,
        std::cmp::Ordering::Less => false,
        std::cmp::Ordering::Equal => incoming_newer,
    };
    if generation(incoming) == generation(held)
        && (held["maintenance"].is_null() || incoming["maintenance"].is_null())
    {
        take = !held["maintenance"].is_null();
    }
    let (winner, other) = if take {
        (incoming, held)
    } else {
        (held, incoming)
    };
    let mut value = winner.clone();
    value["copies"] = Value::Array(merge_backup_copies(winner, other));
    (take, value)
}

/// the copies of `winner` and `other` merged one by one, sorted by app; past
/// [`MAX_BACKUP_COPIES`] the oldest switched-off copies with nothing left to remove go first.
fn merge_backup_copies(winner: &Value, other: &Value) -> Vec<Value> {
    let empty = Vec::new();
    let ours = winner["copies"].as_array().unwrap_or(&empty);
    let theirs = other["copies"].as_array().unwrap_or(&empty);
    let mut merged: Vec<Value> = ours
        .iter()
        .map(|copy| {
            let Some(previous) = theirs.iter().find(|other| other["app"] == copy["app"]) else {
                return copy.clone();
            };
            let (base, spare) = if later_switch(previous, copy) {
                (previous, copy)
            } else {
                (copy, previous)
            };
            preserve_backup_sequences(base, spare)
        })
        .collect();
    merged.extend(
        theirs
            .iter()
            .filter(|copy| !ours.iter().any(|other| other["app"] == copy["app"]))
            .cloned(),
    );
    merged.sort_by(|left, right| left["app"].as_str().cmp(&right["app"].as_str()));
    prune_backup_copies(&mut merged);
    merged
}

/// whether `candidate`'s on/off change beats `current`'s: the later one, an off on a tie.
fn later_switch(candidate: &Value, current: &Value) -> bool {
    let at = |value: &Value| value["switched_at"].as_i64().unwrap_or(0);
    let on = |value: &Value| value["on"].as_bool().unwrap_or(false);
    at(candidate) > at(current) || (at(candidate) == at(current) && on(current) && !on(candidate))
}

/// keeps the record within [`MAX_BACKUP_COPIES`]: a switched-off copy with nothing left to
/// remove stays only to outvote an older "on", so the oldest such copies go first.
pub(crate) fn prune_backup_copies(copies: &mut Vec<Value>) {
    while copies.len() > MAX_BACKUP_COPIES {
        let spent = |copy: &Value| {
            copy["on"] == false
                && copy["placed"]
                    .as_array()
                    .is_none_or(|placed| placed.is_empty())
        };
        let oldest = copies
            .iter()
            .enumerate()
            .filter(|(_, copy)| spent(copy))
            .min_by_key(|(_, copy)| copy["switched_at"].as_i64().unwrap_or(0))
            .map(|(index, _)| index);
        let Some(index) = oldest else {
            return;
        };
        copies.remove(index);
    }
}

/// `copy` with each placement's higher sequence from `other`, the same app's copy elsewhere.
fn preserve_backup_sequences(copy: &Value, other: &Value) -> Value {
    let mut copy = copy.clone();
    if copy["hub"] != other["hub"] {
        return copy;
    }
    let empty = Vec::new();
    let old_placed = other["placed"].as_array().unwrap_or(&empty);
    if let Some(placed) = copy["placed"].as_array_mut() {
        for current in placed {
            let Some(old) = old_placed
                .iter()
                .find(|candidate| candidate["locator"] == current["locator"])
            else {
                continue;
            };
            // a sequence is spent even by a refused put, so the higher one is kept apart from
            // the last saved copy's fields.
            let saved_at = |value: &Value| value["saved_at"].as_i64().unwrap_or(-1);
            let seq = old["seq"]
                .as_u64()
                .unwrap_or(0)
                .max(current["seq"].as_u64().unwrap_or(0));
            let bound = old["bound"].as_bool().unwrap_or(false)
                || current["bound"].as_bool().unwrap_or(false);
            let mut next = if saved_at(old) > saved_at(current) {
                old.clone()
            } else {
                current.clone()
            };
            next["seq"] = Value::from(seq);
            next["bound"] = Value::from(bound);
            *current = next;
        }
    }
    copy
}

pub fn merge_record(local: Option<&SyncRecord>, remote: &SyncRecord, now: u64) -> MergeResult {
    let invalid = MergeResult::Ignore { ahead: None };
    let fields: &[&str] = match remote.kind.as_str() {
        "own_profile" => &["name", "bio", "accent", "avatar", "status", "mutuals_key"],
        "peer_settings" => &["audience", "relay_use", "requests", "notification_policy"],
        "chat_mute" => &["muted"],
        "chat_clear" => &["at"],
        DEVICE_APPEARANCE => &["label", "icon", "app"],
        "friend_edge"
        | "pending_request"
        | "outbound_request"
        | "device_activity"
        | "chat_read"
        | "ignored_identity"
        | "inbox_entry_state"
        | JOINED_APP_KIND
        | GROUP_KIND
        | MEMBERSHIP_KIND
        | BACKUP_MAINTENANCE_KIND => &[],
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
    if remote.kind == BACKUP_MAINTENANCE_KIND {
        let (Some(held_value), Some(incoming_value)) =
            (held.fields.get("value"), incoming.fields.get("value"))
        else {
            return invalid;
        };
        let (take, value) = merge_backup_maintenance(held_value, incoming_value, newer);
        let winner = if take { remote } else { local };
        if winner.record.fields.get("value") == Some(&value) {
            return if take {
                MergeResult::Take(remote.clone())
            } else {
                MergeResult::Keep
            };
        }
        let mut next = winner.clone();
        next.record.fields.insert("value".to_owned(), value);
        next.record.envelope.rev = env.rev.max(held.envelope.rev);
        return MergeResult::Restamp(next);
    }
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
