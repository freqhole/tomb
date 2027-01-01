use std::collections::BTreeMap;

use serde_json::{json, Value};

use crate::{
    identity::PeerKey,
    peer::core::{access::joined_apps, profile::OwnRecord},
    record::{Envelope, RecordLimits},
    social::{
        validate_status, OpaqueSocialRecord, OrderedCursor, ProfileRules, SocialRecord,
        MAX_UNIX_MILLIS,
    },
    sync::{
        hlc::parse_hlc,
        labels,
        merge::{SyncBody, SyncRecord},
        messages::{
            opaque_sync_kind, SyncItem, SyncKind, BACKUP_MAINTENANCE_KIND, DEVICE_APPEARANCE,
            GROUP_KIND, JOINED_APP_KIND, MAX_BYTES, MEMBERSHIP_KIND,
        },
    },
};

use super::{DeviceAppearance, DevicePlatform, PeerError};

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
        "own_profile" => &["name", "bio", "accent", "avatar", "status", "mutuals_key"],
        "peer_settings" => &[
            "audience",
            "relay_use",
            "requests",
            "notification_policy",
            "knocks",
        ],
        "device_activity" => &["lastActiveAt", "app", "platform"],
        DEVICE_APPEARANCE => &["label", "icon", "app"],
        "chat_read" => &["upTo"],
        "chat_mute" => &["muted"],
        "chat_clear" => &["at"],
        JOINED_APP_KIND | GROUP_KIND | MEMBERSHIP_KIND | BACKUP_MAINTENANCE_KIND => &["value"],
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
    }) && fields.get("mutuals_key").is_none_or(|value| {
        value
            .as_str()
            .and_then(crate::social::mutuals::read_key)
            .is_some()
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

/// a `chat_read` record's `upTo`: exactly `{ at, id }`, the newest message read in the thread.
pub(super) fn chat_marker(value: &Value) -> Option<OrderedCursor> {
    let marker: OrderedCursor = serde_json::from_value(value.clone()).ok()?;
    ((0..=MAX_UNIX_MILLIS).contains(&marker.at) && (1..=128).contains(&marker.id.chars().count()))
        .then_some(marker)
}

/// a whole-row synced kind's stored row as a sync record, without its clock.
pub(super) fn project_opaque(row: &OpaqueSocialRecord) -> Result<SyncRecord, PeerError> {
    let mut projected = empty(&row.record_kind, row.id.as_str(), row.updated_at)?;
    projected.record.envelope.rev = row.revision;
    projected.record.envelope.deleted_at = row.deleted_at;
    projected
        .record
        .fields
        .insert("value".to_owned(), row.value.clone());
    if item(&projected)?.bounded() && valid_opaque(&projected) {
        Ok(projected)
    } else {
        Err(PeerError::Invalid("invalid stored synced row"))
    }
}

fn valid_opaque(row: &SyncRecord) -> bool {
    let body = &row.record;
    if row.kind == BACKUP_MAINTENANCE_KIND {
        return body.field_hlc.is_empty()
            && body.envelope.id == BACKUP_MAINTENANCE_KIND
            && !body.envelope.is_deleted()
            && body.fields.get("value").is_some_and(|value| {
                RecordLimits::DEFAULT.contains(value) && valid_backup_maintenance(value)
            });
    }
    if row.kind != JOINED_APP_KIND {
        return body.field_hlc.is_empty()
            && body.fields.get("value").is_some_and(|value| {
                RecordLimits::DEFAULT.contains(value)
                    && crate::peer::core::groups::synced_value(&row.kind, &body.envelope.id, value)
            });
    }
    body.field_hlc.is_empty()
        && body.fields.get("value").is_some_and(|value| {
            if body.envelope.is_deleted() {
                value.is_null()
            } else {
                RecordLimits::DEFAULT.contains(value)
                    && value.as_object().is_some_and(|value| {
                        value.keys().all(|key| {
                            matches!(key.as_str(), "authority" | "app" | "joined_at" | "title")
                        })
                    })
                    && joined_apps::checked_value(&body.envelope.id, value).is_some()
            }
        })
}

const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

/// exactly `required` plus any of `optional`, as the TypeScript strict schema reads it.
fn exact<'a>(
    value: &'a Value,
    required: &[&str],
    optional: &[&str],
) -> Option<&'a serde_json::Map<String, Value>> {
    let object = value.as_object()?;
    (required.iter().all(|key| object.contains_key(*key))
        && object
            .keys()
            .all(|key| required.contains(&key.as_str()) || optional.contains(&key.as_str())))
    .then_some(object)
}

fn canonical_key(value: &Value) -> bool {
    value.as_str().is_some_and(|text| {
        PeerKey::parse(text)
            .and_then(|key| key.canonical_text())
            .is_ok_and(|key| key == text)
    })
}

fn fixed_bytes(value: &Value, length: usize) -> bool {
    use crate::identity::signing::{base64url_decode, base64url_encode};
    value.as_str().is_some_and(|text| {
        base64url_decode(text)
            .is_some_and(|bytes| bytes.len() == length && base64url_encode(&bytes) == text)
    })
}

fn lower_hex(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn locator(value: &Value) -> bool {
    value
        .as_str()
        .and_then(|text| text.strip_prefix("locator:"))
        .is_some_and(lower_hex)
}

fn safe_uint(value: &Value) -> bool {
    value.as_u64().is_some_and(|n| n <= MAX_SAFE_INTEGER)
}

fn backup_placed(value: &Value) -> bool {
    exact(
        value,
        &["locator", "write_seed", "seq", "bound"],
        &["saved_at", "digest"],
    )
    .is_some_and(|placed| {
        locator(&placed["locator"])
            && fixed_bytes(&placed["write_seed"], 32)
            && safe_uint(&placed["seq"])
            && placed["bound"].is_boolean()
            && placed.get("saved_at").is_none_or(safe_uint)
            && placed
                .get("digest")
                .is_none_or(|digest| digest.as_str().is_some_and(lower_hex))
    })
}

fn backup_copy(value: &Value) -> bool {
    exact(value, &["app", "hub", "on", "switched_at", "placed"], &[]).is_some_and(|copy| {
        copy["app"]
            .as_str()
            .is_some_and(|app| (1..=256).contains(&app.chars().count()))
            && canonical_key(&copy["hub"])
            && copy["on"].is_boolean()
            && safe_uint(&copy["switched_at"])
            && copy["placed"].as_array().is_some_and(|placed| {
                placed.len() <= 8
                    && placed.iter().all(backup_placed)
                    && placed.iter().enumerate().all(|(index, one)| {
                        placed[..index]
                            .iter()
                            .all(|other| other["locator"] != one["locator"])
                    })
            })
    })
}

fn backup_maintenance_material(value: &Value, backup_key: &Value) -> bool {
    let Some(maintenance) = exact(
        value,
        &["backup_key", "wrap_key", "locator", "hubs", "write_seed"],
        &[],
    ) else {
        return false;
    };
    let sealed = exact(&maintenance["backup_key"], &["key", "wrapped"], &[]);
    let wrapped =
        sealed.and_then(|sealed| exact(&sealed["wrapped"], &["suite", "nonce", "ciphertext"], &[]));
    let suite = wrapped.and_then(|wrapped| exact(&wrapped["suite"], &["id", "version"], &[]));
    sealed.is_some_and(|sealed| canonical_key(&sealed["key"]) && &sealed["key"] == backup_key)
        && wrapped.is_some_and(|wrapped| {
            fixed_bytes(&wrapped["nonce"], 12) && fixed_bytes(&wrapped["ciphertext"], 48)
        })
        && suite.is_some_and(|suite| suite["id"] == "aes-256-gcm-v1" && suite["version"] == 1)
        && fixed_bytes(&maintenance["wrap_key"], 32)
        && locator(&maintenance["locator"])
        && maintenance["hubs"].as_array().is_some_and(|hubs| {
            hubs.len() <= 8
                && hubs.iter().all(canonical_key)
                && hubs
                    .windows(2)
                    .all(|pair| pair[0].as_str() < pair[1].as_str())
        })
        && fixed_bytes(&maintenance["write_seed"], 32)
}

/// the private sibling-only backup maintenance record, the twin of the TypeScript
/// `backupMaintenanceValue` schema.
pub(crate) fn valid_backup_maintenance(value: &Value) -> bool {
    exact(
        value,
        &[
            "record_version",
            "generation",
            "backup_key",
            "maintenance",
            "copies",
        ],
        &[],
    )
    .is_some_and(|record| {
        record["record_version"] == 1
            && safe_uint(&record["generation"])
            && record["generation"].as_u64() != Some(0)
            && canonical_key(&record["backup_key"])
            && (record["maintenance"].is_null()
                || backup_maintenance_material(&record["maintenance"], &record["backup_key"]))
            && record["copies"].as_array().is_some_and(|copies| {
                copies.len() <= crate::sync::merge::MAX_BACKUP_COPIES
                    && copies.iter().all(backup_copy)
                    && copies.iter().enumerate().all(|(index, one)| {
                        copies[..index]
                            .iter()
                            .all(|other| other["app"] != one["app"])
                    })
            })
    })
}

pub(super) fn parse(value: Value, version: u32) -> Option<SyncRecord> {
    // these kinds carry their key inside the value too, without shrinking the stored row.
    let limits = if value["kind"].as_str().is_some_and(opaque_sync_kind) {
        RecordLimits::new(MAX_BYTES, RecordLimits::DEFAULT.max_depth + 2)
    } else {
        RecordLimits::DEFAULT
    };
    if !limits.contains(&value) || value.as_object()?.len() != 2 {
        return None;
    }
    let row: SyncRecord = serde_json::from_value(value).ok()?;
    let item = item(&row).ok()?;
    let body = &row.record;
    let envelope = &body.envelope;
    let time = |value| crate::social::UnixMillis::new(value).is_ok();
    if !item.kind.supports(version)
        || envelope.v != 1
        || !item.bounded()
        || envelope.rev > MAX_UNIX_MILLIS as u64
        || !time(envelope.updated_at)
        || !envelope.deleted_at.is_none_or(time)
        || envelope
            .origin
            .as_deref()
            .is_some_and(|key| PeerKey::parse(key).is_err())
        || !matches!(
            item.kind,
            SyncKind::PeerSettings | SyncKind::IgnoredIdentity | SyncKind::InboxEntryState
        ) && body.fields.keys().any(|key| {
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
                        "relay_use" => value.as_object().is_some_and(|map| {
                            map.values().all(|choice| {
                                choice
                                    .as_str()
                                    .is_some_and(|choice| choice == "use" || choice == "off")
                            })
                        }),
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
        SyncKind::DeviceAppearance => {
            PeerKey::parse(&item.id)
                .is_ok_and(|key| key.canonical_text().as_deref() == Ok(item.id.as_str()))
                && envelope.deleted_at.is_none()
                && envelope.origin.is_some()
                && body.fields.len() == body.field_hlc.len()
                && body
                    .fields
                    .keys()
                    .all(|field| body.field_hlc.contains_key(field))
                && appearance(&body.fields).is_some()
        }
        SyncKind::IgnoredIdentity => {
            PeerKey::parse(&item.id).is_ok()
                && parse_hlc(&envelope.hlc).is_some_and(|(wall, _, _)| {
                    envelope.updated_at as u64 <= wall
                        && envelope
                            .deleted_at
                            .is_none_or(|at| at >= envelope.updated_at && at as u64 <= wall)
                })
                && body.field_hlc.is_empty()
        }

        SyncKind::ChatRead => body
            .fields
            .get("upTo")
            .is_some_and(|value| chat_marker(value).is_some()),
        SyncKind::ChatMute => {
            (1..=128).contains(&item.id.chars().count())
                && envelope.deleted_at.is_none()
                && body.fields.get("muted").is_some_and(Value::is_boolean)
                && body.field_hlc.contains_key("muted")
        }
        SyncKind::ChatClear => {
            (1..=128).contains(&item.id.chars().count())
                && envelope.deleted_at.is_none()
                && body
                    .fields
                    .get("at")
                    .and_then(Value::as_i64)
                    .is_some_and(|at| crate::social::UnixMillis::new(at).is_ok())
                && body.field_hlc.contains_key("at")
        }
        SyncKind::InboxEntryState => {
            valid_inbox_id(&item.id)
                && envelope.deleted_at.is_none()
                && parse_hlc(&envelope.hlc).is_some()
                && entry_status(&row).is_some()
        }
        SyncKind::PeerJoinedApp
        | SyncKind::PeerGroupMembership
        | SyncKind::PeerGroup
        | SyncKind::BackupMaintenance => valid_opaque(&row) && parse_hlc(&envelope.hlc).is_some(),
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

pub(super) fn appearance(fields: &BTreeMap<String, Value>) -> Option<DeviceAppearance> {
    if fields.values().any(Value::is_null) {
        return None;
    }
    let value = serde_json::to_value(fields).ok()?;
    serde_json::from_value::<DeviceAppearance>(value)
        .ok()
        .filter(DeviceAppearance::valid)
}

pub(super) fn valid_inbox_id(id: &str) -> bool {
    id.encode_utf16().count() <= 256
        && id.split_once(':').is_some_and(|(kind, id)| {
            !id.is_empty()
                && matches!(
                    kind,
                    "item"
                        | "friend-request"
                        | "request-outcome"
                        | "request-failed"
                        | "group-invite"
                        | "share"
                        | "knock"
                        | "knock-outcome"
                        | "admin-event"
                        | "security"
                        | "device-link"
                        | "system"
                        | "chat-message"
                )
        })
}

pub(super) fn entry_status(row: &SyncRecord) -> Option<crate::inbox::read_model::EntryStatus> {
    serde_json::from_value::<crate::inbox::read_model::EntryStatus>(json!(row.record.fields))
        .ok()
        .filter(|status| status.valid())
}

#[cfg(test)]
mod tests {
    use super::parse;

    #[test]
    fn chat_mute_rejects_unknown_versions_and_merges_newer_values() {
        use crate::{
            identity::Ed25519Signer,
            sync::merge::{merge_record, MergeResult},
        };
        use serde_json::json;
        let key = Ed25519Signer::from_seed(&[5; 32])
            .key()
            .canonical_text()
            .unwrap();
        let record = |at: u64, muted: bool| {
            let hlc = format!("{at:016}:0000000000000000:{key}");
            json!({ "kind": "chat_mute", "record": {
                "id": "thread", "v": 1, "rev": 0, "updated_at": at,
                "deleted_at": null, "origin": key, "hlc": hlc,
                "field_hlc": { "muted": hlc }, "muted": muted
            } })
        };
        let first = record(1000, true);
        assert!(parse(first.clone(), 6).is_none());
        let mut future = first.clone();
        future["record"]["v"] = json!(2);
        assert!(parse(future, 7).is_none());
        let held = parse(first, 7).unwrap();
        let newer = parse(record(1001, false), 7).unwrap();
        let merged = merge_record(Some(&held), &newer, 1001);
        assert!(
            matches!(merged, MergeResult::Merge(row) | MergeResult::Restamp(row)
            if row.record.fields["muted"] == false)
        );
    }

    #[test]
    fn shared_notification_records_keep_policy_and_gate_per_entry_lww() {
        use crate::{
            identity::Ed25519Signer,
            sync::{
                merge::{merge_record, MergeResult},
                messages::DEVICE_SYNC_VERSION,
            },
        };
        use serde_json::{json, Value};
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../../fixtures/peer/notifications.json"
        ))
        .unwrap();
        let spec = &fixture["sync"];
        let v = spec["version"].as_u64().unwrap() as u32;
        assert!(v <= DEVICE_SYNC_VERSION);
        let old = spec["previousVersion"].as_u64().unwrap() as u32;
        assert_eq!(v, old + 1);
        let key = Ed25519Signer::from_seed(&[5; 32])
            .key()
            .canonical_text()
            .unwrap();
        let stamp = |name: &str, at: u64| {
            let mut input = spec[name].clone();
            input["record"].as_object_mut().unwrap().extend(
                json!({
                    "v": 1, "rev": 1, "updated_at": at, "deleted_at": null,
                    "origin": key, "hlc": format!("{at:016}:0000000000000000:{key}"),
                })
                .as_object()
                .unwrap()
                .clone(),
            );
            input
        };
        let now = 1_700_000_000_000;
        let policy = parse(stamp("policyWrite", now), old).unwrap();
        assert_eq!(
            policy.record.fields["notification_policy"]["future_flag"],
            true
        );
        let first = stamp("entryWrite", now);
        assert!(parse(first.clone(), old).is_none());
        let first = parse(first, v).unwrap();
        let newer = parse(stamp("newerEntry", now + 1), v).unwrap();
        let unrelated = parse(stamp("unrelatedEntry", now), v).unwrap();
        assert_eq!(
            merge_record(Some(&first), &newer, now),
            MergeResult::Take(newer.clone())
        );
        assert_eq!(merge_record(Some(&newer), &first, now), MergeResult::Keep);
        assert_eq!(
            merge_record(None, &unrelated, now),
            MergeResult::Take(unrelated)
        );
    }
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

    #[test]
    fn backup_maintenance_is_v11_strict_and_merges_by_generation_then_revocation() {
        use crate::{
            identity::Ed25519Signer,
            sync::merge::{merge_record, MergeResult},
        };
        use serde_json::{json, Value};
        let key = Ed25519Signer::from_seed(&[5; 32])
            .key()
            .canonical_text()
            .unwrap();
        let locator = format!("locator:{}", "a".repeat(64));
        let seed = "A".repeat(43);
        // the same shape as the TypeScript sample in ts/src/sync/session.test.ts.
        let value = |generation: u64, live: bool, seq: u64| {
            let maintenance = json!({
                "backup_key": { "key": key, "wrapped": {
                    "suite": { "id": "aes-256-gcm-v1", "version": 1 },
                    "nonce": "A".repeat(16), "ciphertext": "A".repeat(64) } },
                "wrap_key": seed, "locator": locator, "hubs": [key], "write_seed": seed,
            });
            json!({
                "record_version": 1, "generation": generation, "backup_key": key,
                "maintenance": if live { maintenance } else { Value::Null },
                "copies": [{ "app": "freqhole", "hub": key, "on": true, "switched_at": 1,
                    "placed": [{ "locator": locator, "write_seed": seed, "seq": seq, "bound": true }] }],
            })
        };
        let record = |at: u64, value: Value| {
            json!({ "kind": "backup_maintenance", "record": {
                "id": "backup_maintenance", "v": 1, "rev": 1, "updated_at": at,
                "deleted_at": null, "origin": key,
                "hlc": format!("{at:016}:0000000000000000:{key}"), "value": value,
            } })
        };
        assert!(parse(record(1000, value(2, true, 0)), 10).is_none());
        let held = parse(record(1000, value(2, true, 4)), 11).unwrap();
        let mut unknown = value(2, true, 0);
        unknown["extra"] = json!(true);
        assert!(parse(record(1000, unknown), 11).is_none());
        let mut wrong_suite = value(2, true, 0);
        wrong_suite["maintenance"]["backup_key"]["wrapped"]["suite"]["version"] = json!(2);
        assert!(parse(record(1000, wrong_suite), 11).is_none());
        assert!(parse(record(1000, value(0, true, 0)), 11).is_none());

        let winner = |merged: MergeResult| match merged {
            MergeResult::Merge(row) | MergeResult::Restamp(row) => {
                Some(row.record.fields["value"].clone())
            }
            _ => None,
        };
        // a newer write at a lower generation loses.
        let older_generation = parse(record(2000, value(1, true, 1)), 11).unwrap();
        assert!(winner(merge_record(Some(&held), &older_generation, 2000))
            .is_none_or(|merged| merged["generation"] == 2));
        // the sticky revocation wins at the same generation even against a newer live write,
        // and keeps the higher sequence the live side spent.
        let revoked = parse(record(900, value(2, false, 2)), 11).unwrap();
        let merged = winner(merge_record(Some(&held), &revoked, 2000)).unwrap();
        assert!(merged["maintenance"].is_null());
        assert_eq!(merged["copies"][0]["placed"][0]["seq"], 4);
        let live_again = parse(record(3000, value(2, true, 9)), 11).unwrap();
        let revoked_held = parse(record(900, merged), 11).unwrap();
        assert!(winner(merge_record(Some(&revoked_held), &live_again, 3000))
            .is_none_or(|merged| merged["maintenance"].is_null()));
        // a higher generation (a new code) brings maintenance back.
        let next = parse(record(3000, value(3, true, 0)), 11).unwrap();
        let merged = winner(merge_record(Some(&revoked_held), &next, 3000)).unwrap();
        assert_eq!(merged["generation"], 3);
        assert!(!merged["maintenance"].is_null());

        // each copy keeps its later on/off change, whichever write is newer. a stale device
        // holding freqhole "on" (unbound) writes after another device switched it off.
        let mut off = value(2, true, 4);
        off["copies"][0] = json!({ "app": "freqhole", "hub": key, "on": false,
            "switched_at": 2000, "placed": [] });
        let mut stale = value(2, true, 0);
        stale["copies"][0]["placed"][0]["bound"] = json!(false);
        stale["copies"].as_array_mut().unwrap().push(
            json!({ "app": "garden", "hub": key, "on": true, "switched_at": 2500,
                "placed": [] }),
        );
        let off_held = parse(record(2000, off.clone()), 11).unwrap();
        let stale_row = parse(record(3000, stale.clone()), 11).unwrap();
        let merged = winner(merge_record(Some(&off_held), &stale_row, 3000)).unwrap();
        assert_eq!(merged["copies"][0]["app"], "freqhole");
        assert_eq!(merged["copies"][0]["on"], false);
        assert_eq!(merged["copies"][0]["placed"], json!([]));
        assert_eq!(merged["copies"][1]["app"], "garden");
        // the same merge from the other side converges on the same value.
        let stale_held = parse(record(3000, stale), 11).unwrap();
        let off_row = parse(record(2000, off.clone()), 11).unwrap();
        let other_side = winner(merge_record(Some(&stale_held), &off_row, 3000)).unwrap();
        assert_eq!(other_side, merged);
        // a later "on" beats the older off; an off wins a tie.
        let mut on_again = off.clone();
        on_again["copies"][0]["on"] = json!(true);
        on_again["copies"][0]["switched_at"] = json!(2001);
        let (_, merged) = crate::sync::merge::merge_backup_maintenance(&off, &on_again, false);
        assert_eq!(merged["copies"][0]["on"], true);
        on_again["copies"][0]["switched_at"] = json!(2000);
        let (_, merged) = crate::sync::merge::merge_backup_maintenance(&off, &on_again, true);
        assert_eq!(merged["copies"][0]["on"], false);
    }
}
