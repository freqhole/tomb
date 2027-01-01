//! remove when support for shipped flat social records is retired.

mod gossip;

use serde_json::{Map, Value};

pub(super) fn normalize_parties(value: &mut Value, parties: &[&str]) {
    let Some(fields) = value.as_object_mut() else {
        return;
    };
    for party in parties {
        let keys = [
            "node_id",
            "username",
            "bio",
            "avatar_data_url",
            "accent_color",
        ]
        .map(|suffix| format!("{party}_{suffix}"));
        if fields.contains_key(*party) {
            for key in keys {
                fields.remove(&key);
            }
            continue;
        }
        let Some(key) = fields.remove(&keys[0]) else {
            continue;
        };
        let mut card = Map::new();
        if let Some(name) = fields
            .remove(&keys[1])
            .and_then(|value| value.as_str().map(str::to_owned))
        {
            if !name.is_empty() {
                card.insert("display_name".into(), Value::String(name));
            }
        }
        if let Some(bio) = fields.remove(&keys[2]) {
            card.insert("bio".into(), bio);
        }
        if let Some(avatar) = fields
            .remove(&keys[3])
            .and_then(|value| value.as_str().map(str::to_owned))
        {
            if !avatar.is_empty() {
                let (kind, value) = avatar
                    .strip_prefix("blake3:")
                    .map(|hash| ("blake3", hash))
                    .unwrap_or(("data_url", avatar.as_str()));
                card.insert(
                    "avatar".into(),
                    serde_json::json!({"kind": kind, "value": value}),
                );
            }
        }
        if let Some(accent) = fields.remove(&keys[4]) {
            card.insert(
                "ext".into(),
                serde_json::json!({"presentation": {"v": 1, "accent": accent}}),
            );
        }
        let party_ref = if card.is_empty() {
            serde_json::json!({"key": key})
        } else {
            serde_json::json!({"key": key, "card": card})
        };
        fields.insert((*party).to_owned(), party_ref);
    }
}
