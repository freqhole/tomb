//! the link wire: six haruspex-namespaced messages for the additional-kinds registry, sent only on a
//! stream whose hello and hello-ok both advertised [`DEVICE_LINK_FEATURE`]. every message names the
//! offer's nonce. shapes and bounds match the ts codec through the shared link protocol fixture.

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};
use zod_gen_derive::ZodSchema;

use crate::devices::{DeviceOp, DeviceOpKind, DeviceOpStatement};
use crate::identity::signing::base64url_decode;
use crate::identity::{PeerKey, Signature};
use crate::protocol::codec::MAX_DEVICE_OP_DEPS;
use crate::protocol::{KindEntry, RegisteredKind};

pub const DEVICE_LINK_FEATURE: &str = "device-link";
pub const DEVICE_LINK_VERSION: u32 = 1;
pub const MAX_BUNDLE_BYTES: usize = 1024 * 1024;
pub const MAX_BUNDLE_EDGES: usize = 5_000;
pub const MAX_LINK_OPS: usize = 1_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
pub enum LinkFailure {
    #[serde(rename = "expired")]
    Expired,
    #[serde(rename = "wrong_code")]
    WrongCode,
    #[serde(rename = "refused")]
    Refused,
    #[serde(rename = "unreachable")]
    Unreachable,
    #[serde(rename = "timeout")]
    Timeout,
    #[serde(rename = "bad_offer")]
    BadOffer,
    #[serde(rename = "unsupported")]
    Unsupported,
    #[serde(rename = "unauthorized")]
    Unauthorized,
    #[serde(rename = "too_large")]
    TooLarge,
}

/// what rides with the operations; the receiver validates each record again on import.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LinkBundle {
    #[serde(deserialize_with = "nullable")]
    pub profile: Option<Map<String, Value>>,
    #[serde(
        default,
        rename = "profileStatus",
        skip_serializing_if = "Option::is_none"
    )]
    pub profile_status: Option<crate::social::ProfileStatus>,
    #[serde(rename = "friendEdges")]
    pub friend_edges: Vec<Map<String, Value>>,
    #[serde(deserialize_with = "nullable")]
    pub settings: Option<Map<String, Value>>,
}

/// the field must be present, though it may be null.
fn nullable<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Map<String, Value>>, D::Error> {
    Option::deserialize(deserializer)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum LinkMessage {
    #[serde(rename = "haruspex:link-request")]
    Request {
        #[serde(default = "one")]
        v: u8,
        nonce: String,
        identity: PeerKey,
        #[serde(rename = "existingKey")]
        existing_key: PeerKey,
    },
    #[serde(rename = "haruspex:link-confirm")]
    Confirm {
        #[serde(default = "one")]
        v: u8,
        nonce: String,
        ok: bool,
    },
    #[serde(rename = "haruspex:link-add")]
    Add {
        #[serde(default = "one")]
        v: u8,
        nonce: String,
        statement: DeviceOpStatement,
    },
    #[serde(rename = "haruspex:link-accepted")]
    Accepted {
        #[serde(default = "one")]
        v: u8,
        nonce: String,
        accepted: Signature,
    },
    #[serde(rename = "haruspex:link-done")]
    Done {
        #[serde(default = "one")]
        v: u8,
        nonce: String,
        ops: Vec<DeviceOp>,
        bundle: LinkBundle,
    },
    #[serde(rename = "haruspex:link-result")]
    Result {
        #[serde(default = "one")]
        v: u8,
        nonce: String,
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<LinkFailure>,
    },
}

fn one() -> u8 {
    1
}

/// 16 random bytes as unpadded base64url.
pub(crate) fn valid_nonce(nonce: &str) -> bool {
    nonce.len() == 22 && base64url_decode(nonce).is_some_and(|bytes| bytes.len() == 16)
}

fn statement_bounded(statement: &DeviceOpStatement) -> bool {
    statement.deps.len() <= MAX_DEVICE_OP_DEPS
        && statement
            .deps
            .iter()
            .all(|dep| !dep.is_empty() && dep.chars().count() <= 128)
        && statement
            .label
            .as_ref()
            .is_none_or(|label| label.chars().count() <= 64)
}

fn bundle_bounded(bundle: &LinkBundle) -> bool {
    bundle.friend_edges.len() <= MAX_BUNDLE_EDGES
        && serde_json::to_string(bundle).is_ok_and(|text| text.len() <= MAX_BUNDLE_BYTES)
}

impl LinkMessage {
    pub fn nonce(&self) -> &str {
        match self {
            Self::Request { nonce, .. }
            | Self::Confirm { nonce, .. }
            | Self::Add { nonce, .. }
            | Self::Accepted { nonce, .. }
            | Self::Done { nonce, .. }
            | Self::Result { nonce, .. } => nonce,
        }
    }

    fn within_bounds(&self) -> bool {
        valid_nonce(self.nonce())
            && match self {
                Self::Add { statement, .. } => {
                    statement.kind == DeviceOpKind::AddKey
                        && !statement.deps.is_empty()
                        && statement_bounded(statement)
                }
                Self::Done { ops, bundle, .. } => {
                    ops.len() <= MAX_LINK_OPS
                        && ops.iter().all(|op| {
                            !op.id.is_empty()
                                && op.id.chars().count() <= 128
                                && statement_bounded(&op.statement)
                        })
                        && bundle_bounded(bundle)
                }
                _ => true,
            }
    }
}

impl RegisteredKind for LinkMessage {
    fn message_type(&self) -> &str {
        match self {
            Self::Request { .. } => "haruspex:link-request",
            Self::Confirm { .. } => "haruspex:link-confirm",
            Self::Add { .. } => "haruspex:link-add",
            Self::Accepted { .. } => "haruspex:link-accepted",
            Self::Done { .. } => "haruspex:link-done",
            Self::Result { .. } => "haruspex:link-result",
        }
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}

fn checked(message: LinkMessage) -> Result<LinkMessage, serde_json::Error> {
    if message.within_bounds() {
        Ok(message)
    } else {
        Err(<serde_json::Error as serde::de::Error>::custom(
            "link message is outside its bounds",
        ))
    }
}

fn decode(value: Value) -> Result<LinkMessage, serde_json::Error> {
    checked(serde_json::from_value(value)?)
}

fn encode(message: &LinkMessage) -> Result<Value, serde_json::Error> {
    serde_json::to_value(checked(message.clone())?)
}

/// the link kinds for the additional-kinds registry.
pub static LINK_KINDS: &[KindEntry<LinkMessage>] = &[
    KindEntry::haruspex("haruspex:link-request", true, 1, decode, encode),
    KindEntry::haruspex("haruspex:link-confirm", false, 1, decode, encode),
    KindEntry::haruspex("haruspex:link-add", false, 1, decode, encode),
    KindEntry::haruspex("haruspex:link-accepted", false, 1, decode, encode),
    KindEntry::haruspex("haruspex:link-done", false, 1, decode, encode),
    KindEntry::haruspex("haruspex:link-result", false, 1, decode, encode),
];

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::*;
    use crate::protocol::{decode_with_registry, encode_with_registry, RegisteredMessage};

    fn fixture() -> Value {
        serde_json::from_str(include_str!(
            "../../../fixtures/protocol/link/messages.json"
        ))
        .unwrap()
    }

    #[test]
    fn link_messages_fixture_matches() {
        let fixture = fixture();
        for case in fixture["valid"].as_array().unwrap() {
            let decoded = decode_with_registry(case["input"].clone(), LINK_KINDS)
                .unwrap_or_else(|error| panic!("{}: {error}", case["name"]));
            assert!(
                matches!(decoded, RegisteredMessage::Registered(_)),
                "{}",
                case["name"]
            );
            let encoded = encode_with_registry(&decoded, LINK_KINDS).unwrap();
            assert_eq!(encoded, case["expect"], "{}", case["name"]);
        }
        for case in fixture["invalid"].as_array().unwrap() {
            assert!(
                decode_with_registry(case["input"].clone(), LINK_KINDS).is_err(),
                "{}",
                case["name"]
            );
        }
        for case in fixture["future"].as_array().unwrap() {
            let decoded = decode_with_registry(case["input"].clone(), LINK_KINDS).unwrap();
            assert!(
                matches!(decoded, RegisteredMessage::Unsupported(_)),
                "{}",
                case["name"]
            );
        }
        for case in fixture["passthrough"].as_array().unwrap() {
            let decoded = decode_with_registry(case["input"].clone(), LINK_KINDS).unwrap();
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
    }

    #[test]
    fn link_statements_accept_all_dependency_heads_within_the_bound() {
        let mut input = fixture()["valid"][2]["input"].clone();
        input["statement"]["deps"] =
            json!((0..300).map(|i| format!("head-{i}")).collect::<Vec<_>>());
        assert_eq!(encode(&decode(input.clone()).unwrap()).unwrap(), input);
        input["statement"]["deps"] =
            json!((0..513).map(|i| format!("head-{i}")).collect::<Vec<_>>());
        assert!(decode(input).is_err());
    }
}
