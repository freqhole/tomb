use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::devices::{DeviceOp, IdentityRef};
use crate::identity::signing::{MAX_SIGNATURE_VALUE_BYTES, MAX_SUITE_BYTES};
use crate::identity::{PeerKey, Signature};
use crate::protocol::{KindEntry, RegisteredKind};

pub const MAX_FRIEND_AUTHORITY: usize = 32;
pub const MAX_DEVICE_OPS: usize = 64;
pub const DEVICE_OPS_FEATURE: &str = "device-ops";
pub const DEVICE_OPS_VERSION: u8 = 1;
const DEVICE_OPS_TYPE: &str = "haruspex:device-ops";

fn bounded_key(key: &PeerKey) -> bool {
    key.canonical_text().is_ok_and(|text| text.len() <= 256)
}

fn bounded_signature(signature: &Signature) -> bool {
    (1..=MAX_SUITE_BYTES).contains(&signature.suite.len())
        && signature.value.len() <= MAX_SIGNATURE_VALUE_BYTES
}

/// a friend statement signature can name a device other than the statement's author.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "FriendSignatureFields")]
pub struct FriendSignature {
    #[serde(flatten)]
    signature: Signature,
    #[serde(skip_serializing_if = "Option::is_none")]
    by: Option<PeerKey>,
}

#[derive(Deserialize)]
struct FriendSignatureFields {
    suite: String,
    value: String,
    #[serde(default, deserialize_with = "present_key")]
    by: Option<PeerKey>,
}

fn present_key<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<PeerKey>, D::Error> {
    PeerKey::deserialize(deserializer).map(Some)
}

impl TryFrom<FriendSignatureFields> for FriendSignature {
    type Error = &'static str;

    fn try_from(fields: FriendSignatureFields) -> Result<Self, Self::Error> {
        let signature = Signature {
            suite: fields.suite,
            value: fields.value,
        };
        if !bounded_signature(&signature) || fields.by.as_ref().is_some_and(|key| !bounded_key(key))
        {
            return Err("friend signature is outside its bounds");
        }
        Ok(Self::new(signature, fields.by))
    }
}

impl From<Signature> for FriendSignature {
    fn from(signature: Signature) -> Self {
        Self::new(signature, None)
    }
}

impl FriendSignature {
    pub fn new(signature: Signature, by: Option<PeerKey>) -> Self {
        Self { signature, by }
    }

    pub fn signature(&self) -> &Signature {
        &self.signature
    }

    pub fn by(&self) -> Option<&PeerKey> {
        self.by.as_ref()
    }
}

fn bounded_ops(ops: &[DeviceOp], max: usize) -> bool {
    let id = |text: &str| !text.is_empty() && text.encode_utf16().count() <= 128;
    ops.len() <= max
        && ops.iter().all(|op| {
            let statement = &op.statement;
            id(&op.id)
                && [&statement.identity, &statement.key, &statement.by]
                    .into_iter()
                    .all(bounded_key)
                && statement.deps.len() <= 64
                && statement.deps.iter().all(|dep| id(dep))
                && statement
                    .label
                    .as_ref()
                    .is_none_or(|label| label.chars().count() <= 64)
                && bounded_signature(&op.signature)
                && op.accepted.as_ref().is_none_or(bounded_signature)
        })
}

pub(in crate::protocol) mod authority {
    use super::*;

    pub fn deserialize<'de, D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<Vec<DeviceOp>>, D::Error> {
        let ops = Vec::<DeviceOp>::deserialize(deserializer)?;
        if !bounded_ops(&ops, MAX_FRIEND_AUTHORITY) {
            return Err(serde::de::Error::custom(
                "friend authority is outside its bounds",
            ));
        }
        Ok(Some(ops))
    }

    pub fn serialize<S: serde::Serializer>(
        ops: &Option<Vec<DeviceOp>>,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        if ops
            .as_ref()
            .is_some_and(|ops| !bounded_ops(ops, MAX_FRIEND_AUTHORITY))
        {
            return Err(serde::ser::Error::custom(
                "friend authority is outside its bounds",
            ));
        }
        ops.serialize(serializer)
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename = "haruspex:device-ops")]
#[non_exhaustive]
pub struct DeviceOpsMessage {
    #[serde(default = "version")]
    pub v: u8,
    pub identity: IdentityRef,
    pub ops: Vec<DeviceOp>,
}

const fn version() -> u8 {
    DEVICE_OPS_VERSION
}

impl DeviceOpsMessage {
    pub fn new(identity: IdentityRef, ops: Vec<DeviceOp>) -> Self {
        Self {
            v: version(),
            identity,
            ops,
        }
    }

    fn check(&self) -> Result<(), serde_json::Error> {
        if self.v == version()
            && bounded_key(&self.identity)
            && bounded_ops(&self.ops, MAX_DEVICE_OPS)
        {
            Ok(())
        } else {
            Err(serde::de::Error::custom("device-ops is outside its bounds"))
        }
    }
}

impl RegisteredKind for DeviceOpsMessage {
    fn message_type(&self) -> &str {
        DEVICE_OPS_TYPE
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}

fn decode(value: Value) -> Result<DeviceOpsMessage, serde_json::Error> {
    let message: DeviceOpsMessage = serde_json::from_value(value)?;
    message.check()?;
    Ok(message)
}

fn encode(message: &DeviceOpsMessage) -> Result<Value, serde_json::Error> {
    message.check()?;
    serde_json::to_value(message)
}

pub static DEVICE_OPS_KINDS: &[KindEntry<DeviceOpsMessage>] = &[KindEntry::haruspex(
    DEVICE_OPS_TYPE,
    false,
    DEVICE_OPS_VERSION,
    decode,
    encode,
)];
