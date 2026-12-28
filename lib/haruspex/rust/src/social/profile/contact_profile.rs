//! profile values suitable for a portable contact view; this is not identity proof.

use serde::{Deserialize, Serialize};

use super::super::core::decision::{safe_accent, serialize_accent};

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
}
