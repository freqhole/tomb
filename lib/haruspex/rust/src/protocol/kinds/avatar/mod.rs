//! the profile picture wire kinds; exchange requires hello agreement on profile-avatar.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::super::{KindEntry, RegisteredKind};
use crate::social::is_avatar_reference;

pub(crate) const FEATURE: &str = "profile-avatar";
pub(crate) const VERSION: u32 = 1;

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", deny_unknown_fields)]
pub(crate) enum AvatarMessage {
    #[serde(rename = "haruspex:avatar-request")]
    Request { v: u32, hash: String },
    #[serde(rename = "haruspex:avatar")]
    Reply {
        v: u32,
        hash: String,
        #[serde(deserialize_with = "Option::deserialize")]
        data: Option<String>,
    },
}

impl RegisteredKind for AvatarMessage {
    fn message_type(&self) -> &str {
        match self {
            Self::Request { .. } => "haruspex:avatar-request",
            Self::Reply { .. } => "haruspex:avatar",
        }
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}

impl AvatarMessage {
    fn check(&self) -> Result<(), serde_json::Error> {
        let (v, hash) = match self {
            Self::Request { v, hash } | Self::Reply { v, hash, .. } => (*v, hash),
        };
        if v != VERSION || !is_avatar_reference(hash) {
            return Err(serde::de::Error::custom(
                "invalid avatar message version or hash",
            ));
        }
        Ok(())
    }
}

fn decode(value: Value) -> Result<AvatarMessage, serde_json::Error> {
    let message: AvatarMessage = serde_json::from_value(value)?;
    message.check()?;
    Ok(message)
}

fn encode(message: &AvatarMessage) -> Result<Value, serde_json::Error> {
    message.check()?;
    serde_json::to_value(message)
}

pub(crate) const KINDS: &[KindEntry<AvatarMessage>] = &[
    KindEntry::haruspex("haruspex:avatar-request", true, 1, decode, encode),
    KindEntry::haruspex("haruspex:avatar", false, 1, decode, encode),
];
