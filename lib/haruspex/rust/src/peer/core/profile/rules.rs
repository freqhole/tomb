use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    protocol::kinds::profile::valid_profile_ext,
    record::{Ext, RecordLimits},
    social::{
        ContactProfile, ProfileRules, ProfileRulesError, ProfileStatus, MAX_UNIX_MILLIS,
        PROFILE_PRESENTATION_NAMESPACE,
    },
};

#[derive(Debug, Serialize)]
#[non_exhaustive]
pub struct PeerProfile {
    #[serde(flatten)]
    pub card: ContactProfile,
    pub ext: BTreeMap<String, Value>,
    /// the own status while its `clearAt` has not passed.
    pub status: Option<ProfileStatus>,
}

/// written by hand: the derive cannot flatten `card` or describe the `BTreeMap` ext.
impl zod_gen::ZodSchema for PeerProfile {
    fn zod_schema() -> String {
        format!(
            "{}.extend({{ ext: {}, status: {} }})",
            ContactProfile::zod_schema(),
            zod_gen::zod_record(&Value::zod_schema()),
            Option::<ProfileStatus>::zod_schema()
        )
    }
}

/// absent fields stay as they are; explicit null clears a field or an ext namespace.
#[derive(Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
#[non_exhaustive]
pub struct ProfilePatch {
    #[serde(deserialize_with = "present")]
    pub name: Option<String>,
    #[serde(deserialize_with = "present")]
    pub bio: Option<Option<String>>,
    #[serde(deserialize_with = "present")]
    pub avatar: Option<Option<String>>,
    #[serde(deserialize_with = "present")]
    pub accent: Option<Option<f64>>,
    #[serde(deserialize_with = "present")]
    pub ext: Option<BTreeMap<String, Option<Value>>>,
    /// checked by the profile rules, not by its shape, so a malformed status gets a status code.
    #[serde(deserialize_with = "present")]
    pub status: Option<Option<Value>>,
}

fn present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum ProfileUpdateError {
    #[error(transparent)]
    Rules(#[from] ProfileRulesError),
    #[error("accent must be a safe integer")]
    AccentInvalid,
    #[error("invalid profile extension namespace or value")]
    ExtInvalid,
    #[error("profile extensions exceed their size or depth limit")]
    ExtTooLarge,
}

impl ProfileUpdateError {
    pub fn code(&self) -> &'static str {
        use ProfileRulesError::*;
        match self {
            Self::Rules(InvalidLimit) => "invalid_limit",
            Self::Rules(DisplayNameTooLong) => "display_name_too_long",
            Self::Rules(DisplayNameForbiddenCharacter) => "display_name_forbidden_character",
            Self::Rules(BioTooLong) => "bio_too_long",
            Self::Rules(BioTooManyLines) => "bio_too_many_lines",
            Self::Rules(BioForbiddenCharacter) => "bio_forbidden_character",
            Self::Rules(AvatarTooLarge) => "avatar_too_large",
            Self::Rules(AvatarInvalid) => "avatar_invalid",
            Self::Rules(HandleInvalid) => "handle_invalid",
            Self::Rules(StatusTooLong) => "status_too_long",
            Self::Rules(StatusForbiddenCharacter) => "status_forbidden_character",
            Self::Rules(StatusEmojiInvalid) => "status_emoji_invalid",
            Self::Rules(StatusClearAtInvalid) => "status_clear_at_invalid",
            Self::Rules(StatusInvalid) => "status_invalid",
            Self::AccentInvalid => "accent_invalid",
            Self::ExtInvalid => "ext_invalid",
            Self::ExtTooLarge => "ext_too_large",
        }
    }
}

pub(super) fn ext_version(value: &Value) -> Option<u64> {
    value
        .get("v")?
        .as_f64()
        .filter(|&v| v.fract() == 0.0 && (1.0..=MAX_UNIX_MILLIS as f64).contains(&v))
        .map(|v| v as u64)
}

impl ProfilePatch {
    /// validates every field before anything is written. returns an inline picture only for a replacement.
    pub(super) fn apply(
        self,
        profile: &mut PeerProfile,
        rules: ProfileRules,
        now: i64,
    ) -> Result<Option<String>, ProfileUpdateError> {
        if let Some(name) = self.name {
            profile.card.name = rules.validate_display_name(&name)?;
        }
        if let Some(bio) = self.bio {
            profile.card.bio = bio
                .as_deref()
                .map(|value| rules.validate_bio(value))
                .transpose()?;
        }
        if let Some(status) = self.status {
            profile.status = status
                .map(|value| rules.validate_status(&value, Some(now)))
                .transpose()?;
        }
        if let Some(accent) = self.accent {
            profile.card.accent = accent
                .map(|n| {
                    if n.fract() == 0.0 && n.abs() <= MAX_UNIX_MILLIS as f64 {
                        Ok(n as i64)
                    } else {
                        Err(ProfileUpdateError::AccentInvalid)
                    }
                })
                .transpose()?;
        }
        let picture = match self.avatar {
            Some(Some(data)) => {
                rules.validate_avatar(&data)?;
                if !data.starts_with("data:") {
                    return Err(ProfileRulesError::AvatarInvalid.into());
                }
                Some(data)
            }
            Some(None) => {
                profile.card.avatar = None;
                None
            }
            None => None,
        };
        if let Some(ext) = self.ext {
            for (namespace, value) in ext {
                if namespace.is_empty()
                    || namespace == PROFILE_PRESENTATION_NAMESPACE
                    || super::PEER_OWNED.contains(&namespace.as_str())
                {
                    return Err(ProfileUpdateError::ExtInvalid);
                }
                if let Some(value) = value {
                    ext_version(&value).ok_or(ProfileUpdateError::ExtInvalid)?;
                    profile.ext.insert(namespace, value);
                } else {
                    profile.ext.remove(&namespace);
                }
            }
            if !RecordLimits::DEFAULT.contains(&profile.ext) {
                return Err(ProfileUpdateError::ExtTooLarge);
            }
            let mut ext = Ext::new();
            for (namespace, value) in &profile.ext {
                ext.set(namespace, value.clone());
            }
            if !valid_profile_ext(&ext) {
                return Err(ProfileUpdateError::ExtInvalid);
            }
        }
        Ok(picture)
    }
}
