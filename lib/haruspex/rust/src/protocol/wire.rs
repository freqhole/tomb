use serde::de::Error as DeError;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;

use super::messages::CoreMessage;
use super::registry;
use super::UnsupportedReason;

#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
pub struct UnsupportedMessage {
    pub message_type: String,
    pub reason: UnsupportedReason,
    pub raw: Value,
}

impl UnsupportedMessage {
    pub fn new(message_type: impl Into<String>, reason: UnsupportedReason, raw: Value) -> Self {
        Self {
            message_type: message_type.into(),
            reason,
            raw,
        }
    }

    pub fn is_request(&self) -> bool {
        super::messages::is_request_type(&self.message_type)
    }

    pub fn reply_text(&self) -> String {
        match &self.reason {
            UnsupportedReason::UnknownType => {
                format!("unknown friendz message type \"{}\"", self.message_type)
            }
            UnsupportedReason::Version { v } => format!(
                "unsupported version {v} of friendz message type \"{}\"",
                self.message_type
            ),
            UnsupportedReason::AuthorizingValue { field } => format!(
                "unsupported value in \"{field}\" of friendz message type \"{}\"",
                self.message_type
            ),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
pub enum FriendzMessage {
    Core(CoreMessage),
    Unsupported(UnsupportedMessage),
    AppExtension {
        message_type: String,
        payload: Value,
    },
}

impl FriendzMessage {
    pub fn message_type(&self) -> &str {
        match self {
            FriendzMessage::Core(core) => core.message_type(),
            FriendzMessage::AppExtension { message_type, .. } => message_type,
            FriendzMessage::Unsupported(message) => &message.message_type,
        }
    }
}

impl Serialize for FriendzMessage {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match self {
            FriendzMessage::Core(core) => {
                let kind = registry::get_kind(core.message_type()).ok_or_else(|| {
                    serde::ser::Error::custom("unregistered friendz message type")
                })?;
                (kind.encode)(core)
                    .map_err(serde::ser::Error::custom)?
                    .serialize(serializer)
            }
            FriendzMessage::AppExtension { payload, .. } => payload.serialize(serializer),
            FriendzMessage::Unsupported(message) => message.raw.serialize(serializer),
        }
    }
}

impl<'de> Deserialize<'de> for FriendzMessage {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let value = Value::deserialize(deserializer)?;
        if !value.is_object() {
            return Err(DeError::custom("friendz message must be an object"));
        }
        let type_str = value
            .get("type")
            .and_then(|t| t.as_str())
            .ok_or_else(|| DeError::missing_field("type"))?
            .to_string();

        if type_str.contains(':') {
            return Ok(FriendzMessage::AppExtension {
                message_type: type_str,
                payload: value,
            });
        }

        let Some(kind) = registry::get_kind(&type_str) else {
            return Ok(FriendzMessage::Unsupported(UnsupportedMessage::new(
                type_str,
                UnsupportedReason::UnknownType,
                value,
            )));
        };
        if let Some(version) = value.get("v") {
            if let Some(v) = version.as_u64() {
                if v > u64::from(kind.max_v) {
                    return Ok(FriendzMessage::Unsupported(UnsupportedMessage::new(
                        type_str,
                        UnsupportedReason::Version { v },
                        value,
                    )));
                }
            } else if !version.is_u64() {
                return Err(DeError::custom("invalid message version"));
            }
        }
        if let Some(field) = find_unknown_authorizing_value(&value, &type_str) {
            return Ok(FriendzMessage::Unsupported(UnsupportedMessage::new(
                type_str,
                UnsupportedReason::AuthorizingValue { field },
                value,
            )));
        }
        let mut value = value;
        if type_str == "gossip-digest" {
            if let Some(object) = value.as_object_mut() {
                let dropped = super::kinds::gossip::drop_unsupported_digest_entries(object);
                if dropped > 0 {
                    tracing::warn!(
                        count = dropped,
                        "dropped gossip digest entries with unsupported authorizing values"
                    );
                }
            }
        }
        let core = (kind.decode)(value).map_err(DeError::custom)?;
        Ok(FriendzMessage::Core(core))
    }
}

fn find_unknown_authorizing_value(value: &Value, message_type: &str) -> Option<String> {
    let obj = value.as_object()?;
    let unknown = |field: &str| {
        obj.get(field)
            .and_then(Value::as_str)
            .is_some_and(|s| !matches!(s, "viewer" | "member" | "admin" | "root"))
    };
    match message_type {
        "knock-outcome" => {
            if obj
                .get("status")
                .and_then(Value::as_str)
                .is_some_and(|s| !matches!(s, "pending" | "accepted" | "denied"))
            {
                Some("status".into())
            } else if unknown("grantedRole") {
                Some("grantedRole".into())
            } else {
                None
            }
        }
        "acl-change" if unknown("newRole") => Some("newRole".into()),
        "knock-request" => {
            let scope = obj.get("scope")?.as_object()?;
            if scope
                .get("kind")
                .and_then(Value::as_str)
                .is_some_and(|s| !matches!(s, "account" | "browse" | "resource"))
            {
                return Some("scope.kind".into());
            }
            if scope.get("kind").and_then(Value::as_str) == Some("resource")
                && scope
                    .get("requestedRole")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !matches!(s, "viewer" | "member" | "admin" | "root"))
            {
                return Some("scope.requestedRole".into());
            }
            None
        }
        _ => None,
    }
}
