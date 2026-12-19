//! peer presentation and profile storage.

pub mod sqlite;
pub mod store;

pub use store::PeerDirectory;

use serde::{Deserialize, Serialize};

use crate::record::Ext;

pub(crate) fn accent_to_hex(color: i64) -> String {
    if color < 0 {
        format!("#-{:06x}", color.unsigned_abs())
    } else {
        format!("#{:06x}", color)
    }
}

pub(crate) fn accent_from_hex(hex: &str) -> Option<i64> {
    i64::from_str_radix(hex.trim_start_matches('#'), 16).ok()
}

pub(crate) mod accent_color_serde {
    use serde::{de::Error, Deserialize, Deserializer, Serialize, Serializer};

    use super::{accent_from_hex, accent_to_hex};

    pub fn serialize<S>(value: &Option<i64>, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        value.map(accent_to_hex).serialize(serializer)
    }

    pub fn deserialize<'de, D>(deserializer: D) -> Result<Option<i64>, D::Error>
    where
        D: Deserializer<'de>,
    {
        Option::<String>::deserialize(deserializer)?
            .map(|hex| {
                accent_from_hex(&hex)
                    .ok_or_else(|| D::Error::custom(format!("invalid accent color: {hex}")))
            })
            .transpose()
    }
}

/// a peer's presented profile, separate from authenticated identity claims.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PeerProfile {
    pub node_id: String,
    pub display_name: Option<String>,
    pub alias: Option<String>,
    pub bio: Option<String>,
    pub avatar_blake3: Option<String>,
    /// canonical rgb integer; `0` is the no-accent sentinel and is also black.
    #[serde(default, with = "accent_color_serde")]
    pub accent_color: Option<i64>,
    /// opaque app-owned namespaces; omitted for profiles without extensions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ext: Option<Ext>,
    pub is_self: bool,
    pub is_hub: bool,
    pub first_seen: i64,
    pub last_seen: i64,
}

#[cfg(test)]
mod tests {
    use super::PeerProfile;
    use serde_json::json;

    #[test]
    fn profile_accent_preserves_legacy_json_shape() {
        let value = json!({
            "node_id": "node-a",
            "display_name": null,
            "alias": null,
            "bio": null,
            "avatar_blake3": null,
            "accent_color": "###abc",
            "is_self": false,
            "is_hub": false,
            "first_seen": 1,
            "last_seen": 2
        });
        let mut profile: PeerProfile = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(profile.accent_color, Some(0xabc));
        assert_eq!(profile.ext, None);
        let serialized = serde_json::to_value(&profile).unwrap();
        assert_eq!(serialized["accent_color"], "#000abc");
        assert!(serialized.get("ext").is_none());
        assert_eq!(
            serde_json::from_value::<PeerProfile>(serialized).unwrap(),
            profile
        );

        profile.accent_color = None;
        let serialized = serde_json::to_value(&profile).unwrap();
        assert_eq!(serialized["accent_color"], json!(null));
        assert_eq!(
            serde_json::from_value::<PeerProfile>(serialized).unwrap(),
            profile
        );

        let mut invalid = value;
        invalid["accent_color"] = json!("#not-hex");
        assert!(serde_json::from_value::<PeerProfile>(invalid).is_err());
    }
}
