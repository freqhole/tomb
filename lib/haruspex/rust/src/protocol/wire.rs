use serde::de::Error as DeError;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;
use std::any::Any;
use std::convert::Infallible;

use super::messages::CoreMessage;
use super::registry::{self, KindEntry};
use super::UnsupportedReason;

pub(super) const ZOD_OPTIONAL_STRING: &str =
    "z.preprocess((value) => value === null ? undefined : value, z.string().optional())";
pub(super) const ZOD_OPTIONAL_BOOLEAN: &str =
    "z.preprocess((value) => value === null ? undefined : value, z.boolean().optional())";
pub(super) const ZOD_OPTIONAL_ROLE: &str =
    "z.preprocess((value) => value === null ? undefined : value, z.enum(['viewer', 'member', 'admin', 'root']).optional())";
pub(super) const ZOD_OPTIONAL_I64: &str =
    "z.preprocess((value) => value === null ? undefined : value, z.number().int().optional())";
pub(super) const ZOD_OPTIONAL_JSON: &str =
    "z.preprocess((value) => value === null ? undefined : value, z.unknown().optional())";
/// any suite name of 1 to 32 utf-8 bytes and any value up to 16 KiB; the suite table decides the rest.
pub(super) const ZOD_OPTIONAL_SIGNATURE: &str =
    "z.preprocess((value) => value === null ? undefined : value, FriendSignatureWireSchema.optional())";
pub(super) const ZOD_OPTIONAL_AUTHORITY: &str =
    "z.preprocess((value) => value === null ? undefined : value, FriendAuthorityWireSchema.optional())";

/// register protocol-owned wire schemas for TypeScript generation.
pub fn register_types(generator: &mut zod_gen::ZodGenerator) {
    use super::messages::{
        AclChangeWire, BlobOfferWire, BlobSeekWire, ErrorWire, FriendAcceptAckWire,
        FriendAcceptWire, FriendRejectWire, FriendRemoveWire, FriendRequestWire, GossipDigestFriendRequestOutcome,
        GossipDigestPendingFriendRequest, GossipDigestProfileEntry, GossipDigestWire,
        HeartbeatWire, HelloOkWire, HelloWire, IdentityUpdateWire, InviteReplyWire,
        InviteRequestWire, KnockAckWire, KnockOutcomeWire, KnockRequestWire,
        OfflineAnnouncementWire, ProfileRequestWire, ProfileResponseWire,
    };
    generator.add_schema::<AclChangeWire>("AclChange");
    super::kinds::admin::register_types(generator);
    super::kinds::app_membership::register_types(generator);
    generator.add_schema::<BlobOfferWire>("BlobOffer");
    generator.add_schema::<BlobSeekWire>("BlobSeek");
    generator.add_schema::<ErrorWire>("ErrorMessage");
    generator.add_schema::<FriendAcceptAckWire>("FriendAcceptAck");
    generator.add_schema::<FriendAcceptWire>("FriendAccept");
    generator.add_schema::<FriendRejectWire>("FriendReject");
    generator.add_schema::<FriendRemoveWire>("FriendRemove");
    generator.add_schema::<FriendRequestWire>("FriendRequest");
    generator.add_schema::<GossipDigestFriendRequestOutcome>("GossipDigestFriendRequestOutcome");
    generator.add_schema::<GossipDigestPendingFriendRequest>("GossipDigestPendingFriendRequest");
    generator.add_schema::<GossipDigestProfileEntry>("GossipDigestProfileEntry");
    generator.add_schema::<GossipDigestWire>("GossipDigest");
    super::kinds::groups::register_types(generator);
    generator.add_schema::<HeartbeatWire>("Heartbeat");
    generator.add_schema::<HelloOkWire>("HelloOk");
    generator.add_schema::<HelloWire>("Hello");
    generator.add_schema::<IdentityUpdateWire>("IdentityUpdate");
    generator.add_schema::<InviteReplyWire>("InviteReply");
    generator.add_schema::<InviteRequestWire>("InviteRequest");
    generator.add_schema::<KnockAckWire>("KnockAck");
    generator.add_schema::<KnockOutcomeWire>("KnockOutcome");
    generator.add_schema::<KnockRequestWire>("KnockRequest");
    generator.add_schema::<OfflineAnnouncementWire>("OfflineAnnouncement");
    generator.add_schema::<ProfileRequestWire>("ProfileRequest");
    generator.add_schema::<ProfileResponseWire>("ProfileResponse");
    super::kinds::relay_items::register_types(generator);
    super::kinds::seal_tickets::register_types(generator);
}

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
// boxing a variant changes the public enum; listed for a later api change.
#[allow(clippy::large_enum_variant)]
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

/// a separately typed message registered alongside the shipped core kinds.
pub trait RegisteredKind {
    fn message_type(&self) -> &str;
    fn as_any(&self) -> &dyn Any;
}

impl<T: RegisteredKind + ?Sized> RegisteredKind for Box<T> {
    fn message_type(&self) -> &str {
        self.as_ref().message_type()
    }

    fn as_any(&self) -> &dyn Any {
        self.as_ref().as_any()
    }
}

impl RegisteredKind for Infallible {
    fn message_type(&self) -> &str {
        match *self {}
    }

    fn as_any(&self) -> &dyn Any {
        match *self {}
    }
}

/// a decoded message from a registry containing additional core kinds.
#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
// boxing a variant changes the public enum; listed for a later api change.
#[allow(clippy::large_enum_variant)]
pub enum RegisteredMessage<M> {
    Core(CoreMessage),
    Registered(M),
    Unsupported(UnsupportedMessage),
    AppExtension {
        message_type: String,
        payload: Value,
    },
}

fn invalid(message: impl std::fmt::Display) -> serde_json::Error {
    <serde_json::Error as DeError>::custom(message)
}

fn validate_registry<M>(additional: &[KindEntry<M>]) -> Result<(), serde_json::Error> {
    for (index, kind) in additional.iter().enumerate() {
        if kind.ty.is_empty()
            || !kind.may_use()
            || registry::get_kind(kind.ty).is_some()
            || additional[..index].iter().any(|entry| entry.ty == kind.ty)
        {
            return Err(invalid(format!("invalid or duplicate kind: {}", kind.ty)));
        }
    }
    Ok(())
}

/// determine request behavior using both the shipped and additional kinds.
pub fn is_request_with_registry<M>(
    message_type: &str,
    additional: &[KindEntry<M>],
) -> Result<bool, serde_json::Error> {
    validate_registry(additional)?;
    Ok(additional
        .iter()
        .find(|entry| entry.ty == message_type)
        .map(|entry| entry.request)
        .unwrap_or_else(|| super::messages::is_request_type(message_type)))
}

fn encode_entry<M>(
    message_type: &str,
    message: &M,
    kinds: &[KindEntry<M>],
) -> Result<Value, serde_json::Error> {
    let kind = kinds
        .iter()
        .find(|entry| entry.ty == message_type)
        .ok_or_else(|| invalid("unregistered friendz message type"))?;
    let value = (kind.encode)(message)?;
    if value.get("type").and_then(Value::as_str) != Some(message_type) {
        return Err(invalid("encoded friendz message has the wrong type"));
    }
    Ok(value)
}

/// encode a message using the same registry dispatch as `FriendzMessage`.
pub fn encode_with_registry<M: RegisteredKind>(
    message: &RegisteredMessage<M>,
    additional: &[KindEntry<M>],
) -> Result<Value, serde_json::Error> {
    validate_registry(additional)?;
    match message {
        RegisteredMessage::Core(core) => encode_entry(core.message_type(), core, registry::KINDS),
        RegisteredMessage::Registered(message) => {
            encode_entry(message.message_type(), message, additional)
        }
        RegisteredMessage::Unsupported(message) => Ok(message.raw.clone()),
        RegisteredMessage::AppExtension { payload, .. } => Ok(payload.clone()),
    }
}

impl Serialize for FriendzMessage {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match self {
            FriendzMessage::Core(core) => encode_entry(core.message_type(), core, registry::KINDS)
                .map_err(serde::ser::Error::custom)?
                .serialize(serializer),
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
        match decode_with_registry::<Infallible>(value, &[]).map_err(DeError::custom)? {
            RegisteredMessage::Core(core) => Ok(FriendzMessage::Core(core)),
            RegisteredMessage::Unsupported(message) => Ok(FriendzMessage::Unsupported(message)),
            RegisteredMessage::AppExtension {
                message_type,
                payload,
            } => Ok(FriendzMessage::AppExtension {
                message_type,
                payload,
            }),
            RegisteredMessage::Registered(never) => match never {},
        }
    }
}

/// decode with shipped kinds plus the caller's additional, distinct kinds.
pub fn decode_with_registry<M: RegisteredKind>(
    mut value: Value,
    additional: &[KindEntry<M>],
) -> Result<RegisteredMessage<M>, serde_json::Error> {
    validate_registry(additional)?;
    if !value.is_object() {
        return Err(invalid("friendz message must be an object"));
    }
    let type_str = value
        .get("type")
        .and_then(Value::as_str)
        .ok_or_else(|| <serde_json::Error as DeError>::missing_field("type"))?
        .to_string();
    let extra = additional.iter().find(|entry| entry.ty == type_str);
    if extra.is_none() && type_str.contains(':') {
        return Ok(RegisteredMessage::AppExtension {
            message_type: type_str,
            payload: value,
        });
    }

    let builtin = registry::get_kind(&type_str);
    let max_v = match (builtin, extra) {
        (Some(kind), _) => kind.max_v,
        (None, Some(kind)) => kind.max_v,
        (None, None) => {
            return Ok(RegisteredMessage::Unsupported(UnsupportedMessage::new(
                type_str,
                UnsupportedReason::UnknownType,
                value,
            )));
        }
    };
    if let Some(version) = value.get("v") {
        if let Some(v) = version.as_u64() {
            if v > u64::from(max_v) {
                return Ok(RegisteredMessage::Unsupported(UnsupportedMessage::new(
                    type_str,
                    UnsupportedReason::Version { v },
                    value,
                )));
            }
        } else {
            return Err(invalid("invalid message version"));
        }
    }
    if let Some(field) = find_unknown_authorizing_value(&value, &type_str) {
        return Ok(RegisteredMessage::Unsupported(UnsupportedMessage::new(
            type_str,
            UnsupportedReason::AuthorizingValue { field },
            value,
        )));
    }
    if type_str == "gossip-digest" {
        if let Some(object) = value.as_object_mut() {
            let dropped = super::kinds::gossip::drop_unsupported_digest_entries(object);
            if dropped > 0 {
                tracing::warn!(
                    code = "protocol.digest_entry_unsupported",
                    count = dropped,
                    "dropped gossip digest entries with unsupported authorizing values"
                );
            }
        }
    }
    match (builtin, extra) {
        (Some(kind), _) => {
            let core = (kind.decode)(value)?;
            if core.message_type() != type_str {
                return Err(invalid("decoded friendz message has the wrong type"));
            }
            Ok(RegisteredMessage::Core(core))
        }
        (None, Some(kind)) => {
            let message = (kind.decode)(value)?;
            if message.message_type() != type_str {
                return Err(invalid("decoded friendz message has the wrong type"));
            }
            Ok(RegisteredMessage::Registered(message))
        }
        (None, None) => unreachable!("unknown kind returned above"),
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
