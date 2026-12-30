//! profile values suitable for a portable contact view; this is not identity proof.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{
    super::{
        core::decision::{safe_accent, serialize_accent},
        MAX_UNIX_MILLIS,
    },
    fields::{is_avatar_reference, validate_bio, validate_display_name},
};

pub(crate) const REQUEST_PROFILE_KEY: &str = "haruspex.request-profile";
// 2,064 four-byte scalars plus the avatar reference, accent and JSON syntax fit in 8,386 bytes.
pub(crate) const MAX_REQUEST_PROFILE_BYTES: usize = 8_400;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, zod_gen_derive::ZodSchema)]
#[serde(deny_unknown_fields)]
pub struct ContactProfile {
    pub name: String,
    #[serde(default)]
    pub bio: Option<String>,
    #[serde(default)]
    pub avatar: Option<String>,
    #[serde(
        default,
        deserialize_with = "safe_accent",
        serialize_with = "serialize_accent"
    )]
    pub accent: Option<i64>,
}

impl ContactProfile {
    pub(crate) fn normalized(&self) -> Option<Self> {
        let name = validate_display_name(&self.name).ok()?;
        let bio = match self.bio.as_deref() {
            None => None,
            Some(bio) => {
                let checked = validate_bio(bio).ok()?;
                (!checked.is_empty()).then_some(checked)
            }
        };
        if self
            .accent
            .is_some_and(|accent| accent.unsigned_abs() > MAX_UNIX_MILLIS as u64)
        {
            return None;
        }
        Some(Self {
            name,
            bio,
            avatar: self
                .avatar
                .as_deref()
                .filter(|value| is_avatar_reference(value))
                .map(str::to_ascii_lowercase),
            accent: self.accent,
        })
    }

    pub(crate) fn for_request(&self) -> Option<Self> {
        let card = self.normalized()?;
        (!card.name.is_empty()
            || card.bio.is_some()
            || card.avatar.is_some()
            || card.accent.is_some())
        .then_some(card)
        .filter(request_size_ok)
    }

    pub(crate) fn from_request(value: &Value) -> Option<Self> {
        if !request_size_ok(value) {
            return None;
        }
        serde_json::from_value::<Self>(value.clone())
            .ok()?
            .for_request()
    }
}

fn request_size_ok(value: &impl Serialize) -> bool {
    serde_json::to_vec(value).is_ok_and(|bytes| bytes.len() <= MAX_REQUEST_PROFILE_BYTES)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn unknown_fields_and_unsafe_accents_are_refused() {
        assert!(
            serde_json::from_value::<ContactProfile>(json!({"name": "a", "extra": 1})).is_err()
        );
        assert!(
            serde_json::from_value::<ContactProfile>(json!({"name": "a", "accent": 1.5})).is_err()
        );
        let card: ContactProfile = serde_json::from_value(json!({"name": "a"})).unwrap();
        assert_eq!(card.bio, None);
        assert_eq!(card.accent, None);
    }

    #[test]
    fn request_cards_drop_inline_pictures_and_ignore_over_budget_or_unknown_data() {
        let card = ContactProfile::from_request(&json!({
            "name": "", "bio": "only this", "avatar": "data:image/png;base64,aA==",
        }))
        .unwrap();
        assert_eq!(card.bio.as_deref(), Some("only this"));
        assert!(card.avatar.is_none());
        assert!(ContactProfile::from_request(
            &json!({"name": "", "avatar": "data:image/png;base64,aA=="})
        )
        .is_none());
        assert!(ContactProfile::from_request(
            &json!({"name": "guest", "identity": "someone else"})
        )
        .is_none());
        assert!(ContactProfile::from_request(&json!({
            "name": format!("guest{}", " ".repeat(MAX_REQUEST_PROFILE_BYTES)),
        }))
        .is_none());
    }
}
