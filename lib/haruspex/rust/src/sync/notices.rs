use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::hlc::parse_hlc;
use super::merge::{SyncBody, SyncRecord};
use crate::record::canonical_json;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncNotice {
    pub id: String,
    pub kind: String,
    pub record_id: String,
    pub field: String,
    pub previous: Value,
    pub next: Value,
    pub origin: String,
    pub at: u64,
}

fn stamp_for<'a>(row: &'a SyncBody, field: &str, per_field: bool) -> &'a str {
    if per_field {
        row.field_hlc.get(field).map_or("", String::as_str)
    } else {
        &row.envelope.hlc
    }
}

pub fn decide_notices(local: Option<&SyncRecord>, merged: &SyncRecord, at: u64) -> Vec<SyncNotice> {
    let Some(local) = local else {
        return Vec::new();
    };
    let fields: &[&str] = match merged.kind.as_str() {
        "friend_edge" => &["alias", "tags", "status", "deleted_at"],
        "pending_request" | "outbound_request" => &["status", "deleted_at"],
        "own_profile" => &["name", "bio", "accent", "avatar"],
        "peer_settings" => &["audience", "reachability", "relay_policy"],
        _ => return Vec::new(),
    };
    let old = &local.record;
    let next = &merged.record;
    let per_field = matches!(merged.kind.as_str(), "own_profile" | "peer_settings");
    fields
        .iter()
        .filter_map(|&field| {
            let before = stamp_for(old, field, per_field);
            let after = stamp_for(next, field, per_field);
            if after <= before {
                return None;
            }
            let value = |row: &SyncBody| {
                if field == "deleted_at" {
                    row.envelope.deleted_at.map_or(Value::Null, Value::from)
                } else {
                    row.fields.get(field).cloned().unwrap_or(Value::Null)
                }
            };
            let previous = value(old);
            let value = value(next);
            let a = canonical_json(&previous).ok()?;
            let b = canonical_json(&value).ok()?;
            if a.len().max(b.len()) > 4096 || a == b {
                return None;
            }
            let origin = parse_hlc(after)
                .map(|stamp| stamp.2)
                .or_else(|| next.envelope.origin.clone())?;
            let record_id = &next.envelope.id;
            Some(SyncNotice {
                id: serde_json::to_string(&[merged.kind.as_str(), record_id, field, after]).ok()?,
                kind: merged.kind.clone(),
                record_id: record_id.clone(),
                field: field.into(),
                previous,
                next: value,
                origin,
                at,
            })
        })
        .collect()
}
