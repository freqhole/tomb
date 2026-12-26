//! versioned social record bodies and shared peer presentation references.

mod bodies;
mod legacy;

pub use bodies::{
    OutboundRequest, OutboundRequestBody, PendingRequest, PendingRequestBody, RelayedOutcome,
    RelayedOutcomeBody, RelayedRequest, RelayedRequestBody,
};

use serde::{Deserialize, Serialize};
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
    Ignored,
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
            Self::Ignored => "ignored",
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
            "ignored" => Self::Ignored,
            "expired" => Self::Expired,
            _ => Self::Unknown(value.to_owned()),
        }
    }

    pub(crate) fn resolved(&self) -> bool {
        matches!(
            self,
            Self::Accepted | Self::AcceptedPendingAck | Self::Rejected | Self::Ignored
        )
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
    fn profile_value(&self) -> String {
        match self {
            Self::Blake3(hash) => format!("blake3:{hash}"),
            Self::DataUrl(value) => value.clone(),
        }
    }

    pub(crate) fn validate(&self) -> Result<(), String> {
        super::super::profile::fields::validate_avatar(&self.profile_value())
            .map_err(|_| "invalid avatar".to_owned())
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
    /// normalizes profile fields using caller-selected rules, without validating extensions.
    pub fn normalize_with_profile_rules(
        &self,
        rules: &super::super::profile::fields::ProfileRules,
    ) -> Result<Self, super::super::profile::fields::ProfileRulesError> {
        let mut normalized = self.clone();
        normalized.display_name = self
            .display_name
            .as_deref()
            .map(|value| rules.validate_display_name(value))
            .transpose()?;
        normalized.bio = self
            .bio
            .as_deref()
            .map(|value| rules.validate_bio(value))
            .transpose()?;
        if let Some(avatar) = &self.avatar {
            rules.validate_avatar(&avatar.profile_value())?;
        }
        Ok(normalized)
    }

    pub fn validate(&self) -> Result<(), String> {
        self.validate_with_limits(RecordLimits::default())
    }

    pub(crate) fn validate_with_limits(&self, limits: RecordLimits) -> Result<(), String> {
        self.validate_with_policy(limits, &ExtRegistry::standard())
    }

    pub(crate) fn validate_with_policy(
        &self,
        limits: RecordLimits,
        registry: &ExtRegistry,
    ) -> Result<(), String> {
        if let Some(name) = &self.display_name {
            super::super::profile::fields::validate_display_name(name)
                .map_err(|_| "invalid profile display name".to_owned())?;
        }
        if let Some(bio) = &self.bio {
            super::super::profile::fields::validate_bio(bio)
                .map_err(|_| "invalid profile bio".to_owned())?;
        }
        if let Some(avatar) = &self.avatar {
            avatar.validate()?;
        }
        if !self.ext.is_valid_with_limits(limits) {
            return Err("profile extension data exceeds record limits".into());
        }
        registry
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
        self.validate_with_policy(limits, &ExtRegistry::standard())
    }

    pub(crate) fn validate_with_policy(
        &self,
        limits: RecordLimits,
        registry: &ExtRegistry,
    ) -> Result<(), String> {
        self.key
            .canonical_text()
            .map_err(|_| "invalid party peer key".to_owned())?;
        if let Some(card) = &self.card {
            card.validate_with_policy(limits, registry)?;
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::social::{ProfileRules, ProfileRulesError};

    #[test]
    fn profile_card_normalizes_with_effective_rules_without_mutating_extensions() {
        let mut ext = Ext::new();
        ext.set("future", serde_json::json!({"v": 2, "kept": true}));
        let card = ProfileCard {
            display_name: Some("  Alice  ".into()),
            bio: Some("  hi\nx  ".into()),
            avatar: Some(Avatar::DataUrl("data:image/png;base64,AA==".into())),
            ext,
        };
        let rules = ProfileRules::new(5, 6, 2, 100).unwrap();
        let normalized = card.normalize_with_profile_rules(&rules).unwrap();
        assert_eq!(normalized.display_name.as_deref(), Some("Alice"));
        assert_eq!(normalized.bio.as_deref(), Some("hi\nx"));
        assert_eq!(normalized.avatar, card.avatar);
        assert_eq!(normalized.ext, card.ext);
        assert_eq!(card.display_name.as_deref(), Some("  Alice  "));
        assert_eq!(card.bio.as_deref(), Some("  hi\nx  "));

        let policy = ProfileRules::new(3, 6, 2, 100).unwrap();
        assert_eq!(
            card.normalize_with_profile_rules(&rules.intersect(&policy)),
            Err(ProfileRulesError::DisplayNameTooLong)
        );
        let mut invalid = card.clone();
        invalid.bio = Some("a\nb\nc".into());
        assert_eq!(
            invalid.normalize_with_profile_rules(&rules),
            Err(ProfileRulesError::BioTooManyLines)
        );
        let avatar_limit = ProfileRules::new(5, 6, 2, 5).unwrap();
        assert_eq!(
            card.normalize_with_profile_rules(&avatar_limit),
            Err(ProfileRulesError::AvatarTooLarge)
        );
        let mut hashed = card.clone();
        hashed.avatar = Some(Avatar::Blake3("a".repeat(64)));
        assert!(hashed
            .normalize_with_profile_rules(&ProfileRules::new(5, 6, 2, 71).unwrap())
            .is_ok());
        assert_eq!(
            hashed.normalize_with_profile_rules(&ProfileRules::new(5, 6, 2, 70).unwrap()),
            Err(ProfileRulesError::AvatarTooLarge)
        );
        let empty = ProfileCard {
            display_name: None,
            bio: None,
            avatar: None,
            ext: Ext::new(),
        };
        assert_eq!(
            empty
                .normalize_with_profile_rules(&ProfileRules::new(0, 0, 0, 0).unwrap())
                .unwrap(),
            empty
        );
        assert_eq!(card.ext.get_raw("future"), normalized.ext.get_raw("future"));
    }
}
