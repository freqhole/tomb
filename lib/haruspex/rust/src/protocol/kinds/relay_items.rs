//! the relay wire: four haruspex-namespaced messages for the additional-kinds registry, sent only on
//! a stream whose hello and hello-ok both advertised [`RELAY_ITEMS_FEATURE`]. a put is answered by
//! an ack, a batch of items by the ids taken. shapes and bounds match the ts codec through the
//! shared relay-items protocol fixture.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::super::registry::KindEntry;
use super::super::wire::RegisteredKind;
use crate::identity::signing::base64url_decode;

pub const RELAY_ITEMS_FEATURE: &str = "relay-items";
pub const RELAY_ITEMS_VERSION: u32 = 1;
pub const MAX_RELAY_BATCH: usize = 20;
pub const MAX_RELAY_PAYLOAD_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum RelayMessage {
    #[serde(rename = "haruspex:relay-put")]
    Put {
        #[serde(default = "one")]
        v: u8,
        kind: String,
        target: String,
        payload: String,
    },
    #[serde(rename = "haruspex:relay-ack")]
    Ack {
        #[serde(default = "one")]
        v: u8,
        id: String,
        result: RelayAckResult,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<RelayAckReason>,
    },
    #[serde(rename = "haruspex:relay-items")]
    Items {
        #[serde(default = "one")]
        v: u8,
        items: Vec<RelayWireItem>,
    },
    #[serde(rename = "haruspex:relay-taken")]
    Taken {
        #[serde(default = "one")]
        v: u8,
        ids: Vec<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RelayAckResult {
    Stored,
    Duplicate,
    Refused,
}

/// the relay refusals, plus `invalid` for a friend statement whose signature does not check.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RelayAckReason {
    NotAFriend,
    PolicyOff,
    TooLarge,
    Expired,
    Full,
    TooManyFromPeer,
    TooManyForTarget,
    Invalid,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayWireItem {
    pub id: String,
    pub kind: String,
    pub payload: String,
}

fn one() -> u8 {
    1
}

fn text(value: &str, max: usize) -> bool {
    !value.is_empty() && value.chars().count() <= max
}

fn payload(value: &str) -> bool {
    value.len() <= (MAX_RELAY_PAYLOAD_BYTES * 4).div_ceil(3)
        && base64url_decode(value).is_some_and(|bytes| bytes.len() <= MAX_RELAY_PAYLOAD_BYTES)
}

impl RelayMessage {
    fn within_bounds(&self) -> bool {
        match self {
            Self::Put {
                kind,
                target,
                payload: body,
                ..
            } => text(kind, 64) && text(target, 256) && payload(body),
            Self::Ack { id, .. } => text(id, 128),
            Self::Items { items, .. } => {
                items.len() <= MAX_RELAY_BATCH
                    && items.iter().all(|item| {
                        text(&item.id, 128) && text(&item.kind, 64) && payload(&item.payload)
                    })
            }
            Self::Taken { ids, .. } => {
                ids.len() <= MAX_RELAY_BATCH && ids.iter().all(|id| text(id, 128))
            }
        }
    }
}

impl RegisteredKind for RelayMessage {
    fn message_type(&self) -> &str {
        match self {
            Self::Put { .. } => "haruspex:relay-put",
            Self::Ack { .. } => "haruspex:relay-ack",
            Self::Items { .. } => "haruspex:relay-items",
            Self::Taken { .. } => "haruspex:relay-taken",
        }
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}

fn checked(message: RelayMessage) -> Result<RelayMessage, serde_json::Error> {
    if message.within_bounds() {
        Ok(message)
    } else {
        Err(<serde_json::Error as serde::de::Error>::custom(
            "relay message is outside its bounds",
        ))
    }
}

fn decode(value: Value) -> Result<RelayMessage, serde_json::Error> {
    checked(serde_json::from_value(value)?)
}

fn encode(message: &RelayMessage) -> Result<Value, serde_json::Error> {
    serde_json::to_value(checked(message.clone())?)
}

/// the relay kinds for the additional-kinds registry.
pub static RELAY_ITEM_KINDS: &[KindEntry<RelayMessage>] = &[
    KindEntry::haruspex("haruspex:relay-put", true, 1, decode, encode),
    KindEntry::haruspex("haruspex:relay-ack", false, 1, decode, encode),
    KindEntry::haruspex("haruspex:relay-items", true, 1, decode, encode),
    KindEntry::haruspex("haruspex:relay-taken", false, 1, decode, encode),
];

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::*;
    use crate::protocol::{decode_with_registry, encode_with_registry, RegisteredMessage};

    fn fixture() -> Value {
        serde_json::from_str(include_str!(
            "../../../fixtures/protocol/relay-items/messages.json"
        ))
        .unwrap()
    }

    fn expand(value: &Value, case: &Value) -> Value {
        let mut out = value.clone();
        let payload = case["payload_repeat_a"]
            .as_u64()
            .map(|count| Value::String("A".repeat(count as usize)));
        if let (Some(payload), Some(slot)) = (&payload, out.get_mut("payload")) {
            *slot = payload.clone();
        }
        if let Some(items) = out.get_mut("items").and_then(Value::as_array_mut) {
            if let Some(count) = case["repeat_items"].as_u64() {
                *items = vec![items[0].clone(); count as usize];
            }
            if let Some(payload) = &payload {
                for item in items.iter_mut() {
                    item["payload"] = payload.clone();
                }
            }
        }
        out
    }

    #[test]
    fn relay_items_fixture_matches() {
        let fixture = fixture();
        for case in fixture["valid"].as_array().unwrap() {
            let decoded = decode_with_registry(expand(&case["input"], case), RELAY_ITEM_KINDS)
                .unwrap_or_else(|error| panic!("{}: {error}", case["name"]));
            assert!(
                matches!(decoded, RegisteredMessage::Registered(_)),
                "{}",
                case["name"]
            );
            let encoded = encode_with_registry(&decoded, RELAY_ITEM_KINDS).unwrap();
            assert_eq!(encoded, expand(&case["expect"], case), "{}", case["name"]);
        }
        for case in fixture["invalid"].as_array().unwrap() {
            assert!(
                decode_with_registry(expand(&case["input"], case), RELAY_ITEM_KINDS).is_err(),
                "{}",
                case["name"]
            );
        }
        for case in fixture["passthrough"].as_array().unwrap() {
            let decoded = decode_with_registry(case["input"].clone(), RELAY_ITEM_KINDS).unwrap();
            assert_eq!(
                decoded,
                RegisteredMessage::AppExtension {
                    message_type: case["input"]["type"].as_str().unwrap().to_string(),
                    payload: case["input"].clone(),
                },
                "{}",
                case["name"]
            );
        }
    }

    #[test]
    fn apps_cannot_register_a_haruspex_kind() {
        for ty in fixture()["reserved"].as_array().unwrap() {
            let ty: &'static str = Box::leak(ty.as_str().unwrap().to_string().into_boxed_str());
            let entry = KindEntry::new(ty, false, 1, decode, encode);
            assert!(decode_with_registry(json!({"type": "heartbeat"}), &[entry]).is_err());
        }
        let app = KindEntry::new("app:relay-note", false, 1, decode, encode);
        assert!(decode_with_registry(json!({"type": "app:other"}), &[app]).is_ok());
    }
}
