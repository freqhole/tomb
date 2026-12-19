//! versioned social record bodies and shared peer presentation references.

mod bodies;

pub use bodies::{
    OutboundRequest, OutboundRequestBody, PendingRequest, PendingRequestBody, RelayedOutcome,
    RelayedOutcomeBody, RelayedRequest, RelayedRequestBody,
};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use zod_gen::{zod_object, zod_string, ZodSchema};

use crate::{
    identity::PeerKey,
    record::{Ext, ExtRegistry, RecordLimits},
};

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum FriendRequestStatus {
    Pending,
    Accepted,
    AcceptedPendingAck,
    Rejected,
    Expired,
    Unknown(String),
}

impl FriendRequestStatus {
    pub fn as_str(&self) -> &str {
        match self {
            Self::Pending => "pending",
            Self::Accepted => "accepted",
            Self::AcceptedPendingAck => "accepted-pending-ack",
            Self::Rejected => "rejected",
            Self::Expired => "expired",
            Self::Unknown(value) => value,
        }
    }

    pub fn parse(value: &str) -> Self {
        match value {
            "pending" => Self::Pending,
            "accepted" => Self::Accepted,
            "accepted-pending-ack" => Self::AcceptedPendingAck,
            "rejected" => Self::Rejected,
            "expired" => Self::Expired,
            _ => Self::Unknown(value.to_owned()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum FriendOutcome {
    Accepted,
    Rejected,
    Unknown(String),
}

impl FriendOutcome {
    pub fn as_str(&self) -> &str {
        match self {
            Self::Accepted => "accepted",
            Self::Rejected => "rejected",
            Self::Unknown(value) => value,
        }
    }

    pub fn parse(value: &str) -> Self {
        match value {
            "accepted" => Self::Accepted,
            "rejected" => Self::Rejected,
            _ => Self::Unknown(value.to_owned()),
        }
    }
}

macro_rules! string_wire {
    ($ty:ty) => {
        impl Serialize for $ty {
            fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                if Self::parse(self.as_str()) != *self {
                    return Err(serde::ser::Error::custom(
                        "unknown value matches a known value",
                    ));
                }
                serializer.serialize_str(self.as_str())
            }
        }

        impl<'de> Deserialize<'de> for $ty {
            fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                Ok(Self::parse(&String::deserialize(deserializer)?))
            }
        }
    };
}

string_wire!(FriendRequestStatus);
string_wire!(FriendOutcome);

impl ZodSchema for FriendRequestStatus {
    fn zod_schema() -> String {
        "z.string()".to_owned()
    }
}

impl ZodSchema for FriendOutcome {
    fn zod_schema() -> String {
        "z.string()".to_owned()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
#[non_exhaustive]
pub enum Avatar {
    Blake3(String),
    DataUrl(String),
}

impl Avatar {
    pub(crate) fn validate(&self) -> Result<(), String> {
        let value = match self {
            Self::Blake3(hash) => format!("blake3:{hash}"),
            Self::DataUrl(value) => value.clone(),
        };
        super::profile::validate_avatar(&value).map_err(|_| "invalid avatar".to_owned())
    }
}

impl ZodSchema for Avatar {
    fn zod_schema() -> String {
        "z.discriminatedUnion('kind', [z.object({ kind: z.literal('blake3'), value: z.string() }), z.object({ kind: z.literal('data_url'), value: z.string() })])".to_owned()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[non_exhaustive]
pub struct ProfileCard {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bio: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<Avatar>,
    #[serde(default)]
    pub ext: Ext,
}

impl ProfileCard {
    pub fn validate(&self) -> Result<(), String> {
        self.validate_with_limits(RecordLimits::default())
    }

    pub(crate) fn validate_with_limits(&self, limits: RecordLimits) -> Result<(), String> {
        if let Some(name) = &self.display_name {
            super::profile::validate_display_name(name)
                .map_err(|_| "invalid profile display name".to_owned())?;
        }
        if let Some(bio) = &self.bio {
            super::profile::validate_bio(bio).map_err(|_| "invalid profile bio".to_owned())?;
        }
        if let Some(avatar) = &self.avatar {
            avatar.validate()?;
        }
        if !self.ext.is_valid_with_limits(limits) {
            return Err("profile extension data exceeds record limits".into());
        }
        ExtRegistry::standard()
            .validate("social.profile_card", &self.ext, limits)
            .map_err(|error| format!("invalid profile extension: {error:?}"))
    }
}

impl ZodSchema for ProfileCard {
    fn zod_schema() -> String {
        let optional_string = format!("{}.nullish()", zod_string());
        let optional_avatar = format!("{}.nullish()", Avatar::zod_schema());
        zod_object(&[
            ("display_name", &optional_string),
            ("bio", &optional_string),
            ("avatar", &optional_avatar),
            ("ext", &Ext::zod_schema()),
        ])
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[non_exhaustive]
pub struct PartyRef {
    pub key: PeerKey,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card: Option<ProfileCard>,
}

impl PartyRef {
    pub fn new(key: PeerKey, card: Option<ProfileCard>) -> Self {
        Self { key, card }
    }

    pub fn validate(&self) -> Result<(), String> {
        self.validate_with_limits(RecordLimits::default())
    }

    pub(crate) fn validate_with_limits(&self, limits: RecordLimits) -> Result<(), String> {
        self.key
            .canonical_text()
            .map_err(|_| "invalid party peer key".to_owned())?;
        if let Some(card) = &self.card {
            card.validate_with_limits(limits)?;
        }
        Ok(())
    }
}

impl From<PeerKey> for PartyRef {
    fn from(key: PeerKey) -> Self {
        Self { key, card: None }
    }
}

impl std::ops::Deref for PartyRef {
    type Target = PeerKey;

    fn deref(&self) -> &Self::Target {
        &self.key
    }
}

impl ZodSchema for PartyRef {
    fn zod_schema() -> String {
        zod_object(&[
            ("key", &PeerKey::zod_schema()),
            ("card", &format!("{}.nullish()", ProfileCard::zod_schema())),
        ])
    }
}

pub(crate) fn normalize_legacy_party(value: &mut Value, party: &str, prefix: &str) {
    let Some(fields) = value.as_object_mut() else {
        return;
    };
    if fields.contains_key(party) {
        for suffix in [
            "node_id",
            "username",
            "bio",
            "avatar_data_url",
            "accent_color",
        ] {
            fields.remove(&format!("{prefix}_{suffix}"));
        }
        return;
    }
    let key_name = format!("{prefix}_node_id");
    let Some(key) = fields.remove(&key_name) else {
        return;
    };
    let mut card = Map::new();
    let display_name = format!("{prefix}_username");
    if let Some(name) = fields
        .remove(&display_name)
        .and_then(|value| value.as_str().map(str::to_owned))
    {
        if !name.is_empty() {
            card.insert("display_name".into(), Value::String(name));
        }
    }
    let bio = format!("{prefix}_bio");
    if let Some(bio) = fields.remove(&bio) {
        card.insert("bio".into(), bio);
    }
    let avatar = format!("{prefix}_avatar_data_url");
    if let Some(avatar) = fields
        .remove(&avatar)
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
    let accent = format!("{prefix}_accent_color");
    let has_accent = fields.contains_key(&accent);
    let accent_value = fields.remove(&accent).unwrap_or(Value::Null);
    if has_accent {
        card.insert(
            "ext".into(),
            serde_json::json!({"presentation": {"v": 1, "accent": accent_value}}),
        );
    }
    let party_ref = if card.is_empty() {
        serde_json::json!({"key": key})
    } else {
        serde_json::json!({"key": key, "card": card})
    };
    fields.insert(party.to_owned(), party_ref);
}
