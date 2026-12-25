use std::collections::BTreeMap;

use serde_json::{json, Value};

use crate::{
    identity::PeerKey,
    peer::core::profile::OwnRecord,
    record::{Envelope, RecordLimits},
    social::{validate_status, ProfileRules, SocialRecord, MAX_UNIX_MILLIS},
    sync::{
        hlc::parse_hlc,
        labels,
        merge::{SyncBody, SyncRecord},
        messages::{SyncItem, SyncKind},
    },
};

use super::{DevicePlatform, PeerError};

fn fields(kind: &str) -> &'static [&'static str] {
    match kind {
        "friend_edge" => &[
            "peer_key",
            "peer_key_status",
            "status",
            "direction",
            "alias",
            "tags",
            "created_at",
        ],
        "pending_request" => &[
            "from",
            "request_id",
            "received_at",
            "status",
            "relayed_by",
            "expires_at",
            "message",
            "via",
            "vouched_by",
        ],
        "outbound_request" => &["to", "sent_at", "expires_at", "status"],
        "own_profile" => &["name", "bio", "accent", "avatar", "status"],
        "peer_settings" => &["audience", "relay_policy", "requests"],
        "device_activity" => &["lastActiveAt", "app", "platform"],
        _ => &[],
    }
}

pub(super) fn item(row: &SyncRecord) -> Result<SyncItem, PeerError> {
    Ok(SyncItem {
        kind: serde_json::from_value(json!(row.kind))?,
        id: row.record.envelope.id.clone(),
    })
}

pub(super) fn key(row: &SyncRecord) -> Result<String, PeerError> {
    Ok(serde_json::to_string(&[
        &row.kind,
        &row.record.envelope.id,
    ])?)
}

pub(super) fn empty(kind: &str, id: &str, now: i64) -> Result<SyncRecord, PeerError> {
    Ok(SyncRecord {
        kind: kind.to_owned(),
        record: SyncBody {
            envelope: Envelope::new(id, now).map_err(PeerError::Invalid)?,
            field_hlc: BTreeMap::new(),
            fields: BTreeMap::new(),
        },
    })
}

pub(super) fn wire(row: &SyncRecord) -> Result<Value, PeerError> {
    let mut value = serde_json::to_value(row)?;
    let body = value["record"]
        .as_object_mut()
        .expect("record is an object");
    body.entry("hlc").or_insert_with(|| json!(""));
    body.entry("origin").or_insert(Value::Null);
    if matches!(row.kind.as_str(), "own_profile" | "peer_settings") {
        body.entry("field_hlc").or_insert_with(|| json!({}));
    }
    Ok(value)
}

pub(super) fn project(row: &SocialRecord) -> Result<Option<SyncRecord>, PeerError> {
    let envelope = match row {
        SocialRecord::FriendEdge(edge) if edge.peer_key.is_some() => edge.envelope(),
        SocialRecord::PendingRequest(row) => row.envelope.clone(),
        SocialRecord::OutboundRequest(row) => row.envelope.clone(),
        _ => return Ok(None),
    };
    let value = serde_json::to_value(row)?;
    let kind = row.kind().as_str().to_owned();
    let mut projection = BTreeMap::new();
    for &field in fields(&kind) {
        let value = &value["record"][field];
        projection.insert(
            field.to_owned(),
            match field {
                "from" | "to" => json!({ "key": value["key"] }),
                _ => value.clone(),
            },
        );
    }
    Ok(Some(SyncRecord {
        kind,
        record: SyncBody {
            envelope,
            fields: projection,
            field_hlc: BTreeMap::new(),
        },
    }))
}

pub(super) fn materialize(
    row: &SyncRecord,
    local: Option<&SocialRecord>,
) -> Result<SocialRecord, PeerError> {
    let mut value = wire(row)?;
    let body = value["record"]
        .as_object_mut()
        .expect("record is an object");
    let previous = local
        .map(serde_json::to_value)
        .transpose()?
        .unwrap_or(Value::Null);
    let previous = &previous["record"];
    match row.kind.as_str() {
        "friend_edge" => {
            for field in labels::CLOCK_FIELDS {
                body.remove(field);
            }
            for field in ["last_seen_at", "card", "iroh_node_id", "ext"] {
                if let Some(value) = previous.get(field) {
                    body.insert(field.to_owned(), value.clone());
                } else if field != "ext" {
                    body.insert(field.to_owned(), Value::Null);
                }
            }
        }
        "pending_request" | "outbound_request" => {
            let party = if row.kind == "pending_request" {
                "from"
            } else {
                "to"
            };
            if let Some(card) = previous[party].get("card") {
                body.get_mut(party)
                    .and_then(Value::as_object_mut)
                    .ok_or(PeerError::Invalid("invalid sync party"))?
                    .insert("card".to_owned(), card.clone());
            }
            for field in ["ext", "extra"] {
                if let Some(value) = previous.get(field) {
                    body.insert(field.to_owned(), value.clone());
                }
            }
        }
        _ => return Err(PeerError::Invalid("record is not a social sync record")),
    }
    Ok(serde_json::from_value(value)?)
}

fn profile_fields(row: &SyncRecord) -> bool {
    let fields = &row.record.fields;
    let rules = ProfileRules::default();
    fields.get("name").is_none_or(|value| {
        value
            .as_str()
            .is_some_and(|text| rules.validate_display_name(text).is_ok())
    }) && fields.get("bio").is_none_or(|value| {
        value.is_null()
            || value
                .as_str()
                .is_some_and(|text| rules.validate_bio(text).is_ok())
    }) && fields.get("accent").is_none_or(|value| {
        value.is_null()
            || value
                .as_i64()
                .is_some_and(|n| n.unsigned_abs() <= MAX_UNIX_MILLIS as u64)
    }) && fields.get("avatar").is_none_or(|value| {
        value.is_null()
            || value
                .as_str()
                .is_some_and(crate::social::is_avatar_reference)
    }) && fields.get("status").is_none_or(|value| {
        value.is_null()
            || validate_status(value, None)
                .is_ok_and(|status| value["text"].as_str() == Some(status.text.as_str()))
    })
}

/// the sibling's profile fields over the stored own profile.
pub(super) fn profile(row: &SyncRecord, old: OwnRecord) -> Result<OwnRecord, PeerError> {
    let mut value = serde_json::to_value(&old)?;
    value
        .as_object_mut()
        .expect("profile is an object")
        .extend(row.record.fields.clone());
    Ok(serde_json::from_value(value)?)
}

pub(super) fn parse(value: Value, version: u32) -> Option<SyncRecord> {
    if !RecordLimits::DEFAULT.contains(&value) || value.as_object()?.len() != 2 {
        return None;
    }
    let row: SyncRecord = serde_json::from_value(value).ok()?;
    let item = item(&row).ok()?;
    let body = &row.record;
    let envelope = &body.envelope;
    let time = |value| crate::social::UnixMillis::new(value).is_ok();
    if !item.kind.supports(version)
        || envelope.v != 1
        || item.id.encode_utf16().count() > 256
        || envelope.rev > MAX_UNIX_MILLIS as u64
        || !time(envelope.updated_at)
        || !envelope.deleted_at.is_none_or(time)
        || envelope
            .origin
            .as_deref()
            .is_some_and(|key| PeerKey::parse(key).is_err())
        || row.kind != "peer_settings"
            && body.fields.keys().any(|key| {
                !fields(&row.kind).contains(&key.as_str())
                    && !(row.kind == "friend_edge" && labels::CLOCK_FIELDS.contains(&key.as_str()))
            })
        || body.field_hlc.values().any(|stamp| {
            parse_hlc(stamp).is_none_or(|(_, _, origin)| PeerKey::parse(&origin).is_err())
        })
    {
        return None;
    }
    let valid = match item.kind {
        SyncKind::OwnProfile => item.id == row.kind && profile_fields(&row),
        SyncKind::PeerSettings => {
            item.id == row.kind
                && body
                    .fields
                    .iter()
                    .all(|(field, value)| match field.as_str() {
                        "audience" => {
                            matches!(value.as_str(), Some("everyone" | "friends" | "nobody"))
                        }
                        "requests" => {
                            matches!(value.as_str(), Some("allowed" | "not_allowed"))
                        }
                        "relay_policy" => {
                            serde_json::from_value::<crate::relay::RelayPolicy>(value.clone())
                                .is_ok()
                        }
                        _ => true,
                    })
        }
        SyncKind::DeviceActivity => {
            PeerKey::parse(&item.id).is_ok()
                && parse_hlc(&envelope.hlc).is_some_and(|(_, _, origin)| origin == item.id)
                && body
                    .fields
                    .get("lastActiveAt")
                    .and_then(Value::as_i64)
                    .is_some_and(time)
                && body.fields.get("app").is_some_and(|value| {
                    value.is_null()
                        || value.as_object().is_some_and(|object| {
                            object.len() == 2 && crate::version::parse_agent(value).is_some()
                        })
                })
                && body.fields.get("platform").is_some_and(|value| {
                    serde_json::from_value::<DevicePlatform>(value.clone()).is_ok()
                })
        }
        SyncKind::FriendEdge | SyncKind::PendingRequest | SyncKind::OutboundRequest => {
            ["from", "to"].iter().all(|&party| {
                body.fields.get(party).is_none_or(|value| {
                    value
                        .as_object()
                        .is_some_and(|party| party.len() == 1 && party.contains_key("key"))
                })
            }) && materialize(&row, None).ok().is_some_and(|row| match row {
                SocialRecord::FriendEdge(edge) => {
                    edge.peer_key.is_some() && labels::valid_shape(body)
                }
                _ => true,
            })
        }
    };
    valid.then_some(row)
}

#[cfg(test)]
mod tests {
    use super::parse;
    use serde_json::json;

    #[test]
    fn peer_settings_accept_unknown_and_stale_fields_but_validate_known_answers() {
        let record = |requests| {
            json!({
                "kind": "peer_settings",
                "record": {
                    "id": "peer_settings",
                    "v": 1,
                    "rev": 0,
                    "updated_at": 0,
                    "deleted_at": null,
                    "hlc": "",
                    "origin": null,
                    "audience": "friends",
                    "requests": requests,
                    "reachability": "nobody",
                    "profile": { "name": "stale" },
                    "future_setting": { "value": true },
                },
            })
        };

        assert!(parse(record("allowed"), 1).is_some());
        assert!(parse(record("invalid"), 1).is_none());
    }
}
