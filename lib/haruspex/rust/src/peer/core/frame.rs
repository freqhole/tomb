use crate::protocol::codec::{DeviceOpsMessage, DEVICE_OPS_KINDS};
use crate::protocol::{
    decode_with_registry, encode_with_registry,
    kinds::{admin, app_membership, avatar, mutuals},
    CodecError, CoreMessage, GroupMessage, RegisteredKind, RegisteredMessage, RelayMessage,
    SealTicketsMessage, GROUP_KINDS, RELAY_ITEM_KINDS, SEAL_TICKETS_KINDS,
};
use serde::Serialize;

const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;

pub(super) fn encode(message: &impl Serialize) -> Result<Vec<u8>, CodecError> {
    let frame = serde_json::to_vec(message)?;
    check_size(&frame)?;
    Ok(frame)
}

pub(super) enum WireMessage {
    Admin(Option<admin::AdminMessage>),
    AppMembership(app_membership::MembershipMessage),
    Core(Box<CoreMessage>),
    Relay(RelayMessage),
    Avatar(avatar::AvatarMessage),
    Devices(DeviceOpsMessage),
    Group(GroupMessage),
    /// a mutuals query or reply; none for a later version this peer does not know.
    Mutuals(Option<mutuals::MutualsMessage>),
    SealTickets(SealTicketsMessage),
    App {
        app: String,
        body: serde_json::Value,
    },
    Other,
}

impl WireMessage {
    pub(super) fn kind(&self) -> Option<&str> {
        match self {
            Self::Core(message) => Some(message.message_type()),
            Self::Relay(message) => Some(message.message_type()),
            Self::Avatar(message) => Some(message.message_type()),
            Self::Devices(message) => Some(message.message_type()),
            Self::Group(message) => Some(message.message_type()),
            Self::SealTickets(message) => Some(message.message_type()),
            Self::AppMembership(message) => Some(message.message_type()),
            Self::Mutuals(_) | Self::Admin(_) | Self::App { .. } | Self::Other => None,
        }
    }
}

pub(super) fn decode_wire(frame: &[u8]) -> Result<WireMessage, CodecError> {
    check_size(frame)?;
    let mut value: serde_json::Value = serde_json::from_slice(frame)?;
    if matches!(value["type"].as_str(), Some("hello" | "hello-ok"))
        && value.get("avatarBlobId").is_some_and(|id| !id.is_string())
    {
        // an invalid advertisement must not block the handshake or clear the last known hash.
        value["avatarBlobId"] = serde_json::Value::String(String::new());
    }
    if let Some(app) = value["type"]
        .as_str()
        .and_then(super::access::app_data_addressed)
    {
        let app = app.to_owned();
        return Ok(super::access::app_data_decode(&app, value));
    }
    if let Some(kind) = admin::KINDS.iter().find(|entry| value["type"] == entry.ty) {
        return Ok(match decode_with_registry(value, admin::KINDS) {
            Ok(RegisteredMessage::Registered(message)) => WireMessage::Admin(Some(message)),
            // only a recognized request kind can get an unavailable reply.
            _ if kind.request => WireMessage::Admin(None),
            _ => WireMessage::Other,
        });
    }
    if app_membership::KINDS
        .iter()
        .any(|entry| value["type"] == entry.ty)
    {
        return Ok(match decode_with_registry(value, app_membership::KINDS)? {
            RegisteredMessage::Registered(message) => WireMessage::AppMembership(message),
            _ => WireMessage::Other,
        });
    }
    if mutuals::KINDS.iter().any(|entry| value["type"] == entry.ty) {
        return Ok(match decode_with_registry(value, mutuals::KINDS)? {
            RegisteredMessage::Registered(message) => WireMessage::Mutuals(Some(message)),
            _ => WireMessage::Mutuals(None),
        });
    }
    if avatar::KINDS.iter().any(|entry| value["type"] == entry.ty) {
        return Ok(match decode_with_registry(value, avatar::KINDS)? {
            RegisteredMessage::Registered(message) => WireMessage::Avatar(message),
            _ => WireMessage::Other,
        });
    }
    if DEVICE_OPS_KINDS
        .iter()
        .any(|entry| value["type"] == entry.ty)
    {
        return Ok(match decode_with_registry(value, DEVICE_OPS_KINDS)? {
            RegisteredMessage::Registered(message) => WireMessage::Devices(message),
            _ => WireMessage::Other,
        });
    }
    if SEAL_TICKETS_KINDS
        .iter()
        .any(|entry| value["type"] == entry.ty)
    {
        return Ok(match decode_with_registry(value, SEAL_TICKETS_KINDS)? {
            RegisteredMessage::Registered(message) => WireMessage::SealTickets(message),
            _ => WireMessage::Other,
        });
    }
    if GROUP_KINDS.iter().any(|entry| value["type"] == entry.ty) {
        return Ok(match decode_with_registry(value, GROUP_KINDS)? {
            RegisteredMessage::Registered(message) => WireMessage::Group(message),
            _ => WireMessage::Other,
        });
    }
    Ok(match decode_with_registry(value, RELAY_ITEM_KINDS)? {
        RegisteredMessage::Core(message) => WireMessage::Core(Box::new(message)),
        RegisteredMessage::Registered(message) => WireMessage::Relay(message),
        _ => WireMessage::Other,
    })
}

pub(super) fn encode_avatar(message: avatar::AvatarMessage) -> Result<Vec<u8>, CodecError> {
    encode(&encode_with_registry(
        &RegisteredMessage::Registered(message),
        avatar::KINDS,
    )?)
}

pub(super) fn encode_admin(message: admin::AdminMessage) -> Result<Vec<u8>, CodecError> {
    encode(&encode_with_registry(
        &RegisteredMessage::Registered(message),
        admin::KINDS,
    )?)
}

pub(super) fn encode_app_membership(
    message: &app_membership::MembershipMessage,
) -> Result<Vec<u8>, CodecError> {
    encode(&encode_with_registry(
        &RegisteredMessage::Registered(message.clone()),
        app_membership::KINDS,
    )?)
}

pub(super) fn encode_mutuals(message: mutuals::MutualsMessage) -> Result<Vec<u8>, CodecError> {
    encode(&encode_with_registry(
        &RegisteredMessage::Registered(message),
        mutuals::KINDS,
    )?)
}

pub(super) fn check_size(frame: &[u8]) -> Result<(), CodecError> {
    if frame.len() > MAX_FRAME_BYTES {
        return Err(CodecError::MessageTooLarge {
            size: frame.len(),
            max: MAX_FRAME_BYTES,
        });
    }
    Ok(())
}
