use std::collections::BTreeMap;

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

pub type Features = BTreeMap<String, u32>;

pub const RELAY_FEATURE: &str = "relay";
pub const RELAY_VERSION: u32 = 1;
pub const INBOX_FEATURE: &str = "inbox";
pub const INBOX_VERSION: u32 = 1;
pub const GROUPS_FEATURE: &str = "groups";
pub const GROUPS_VERSION: u32 = 2;
/// the seal tickets direct exchange (`haruspex:seal-tickets`); advertised by the peer that runs a
/// seal manager, not by [`haruspex_features`].
pub const SEAL_TICKETS_FEATURE: &str = "seal-tickets";
pub const SEAL_TICKETS_VERSION: u32 = 1;
pub const IDENTITY_SUCCESSION_FEATURE: &str = "identity-succession";

pub fn haruspex_features() -> Features {
    Features::from([
        (GROUPS_FEATURE.to_string(), GROUPS_VERSION),
        (RELAY_FEATURE.to_string(), RELAY_VERSION),
    ])
}

pub fn deserialize_features<'de, D>(deserializer: D) -> Result<Features, D::Error>
where
    D: Deserializer<'de>,
{
    let value = Value::deserialize(deserializer)?;
    Ok(parse_features(&value))
}

fn parse_features(value: &Value) -> Features {
    let Some(object) = value.as_object() else {
        return Features::new();
    };
    object
        .iter()
        .filter_map(|(name, version)| {
            if name.is_empty() || name == "__proto__" {
                return None;
            }
            version
                .as_u64()
                .filter(|v| (1..=u64::from(u32::MAX)).contains(v))
                .map(|v| (name.clone(), v as u32))
        })
        .collect()
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Agreed(Features);

impl Agreed {
    pub fn none() -> Self {
        Self(Features::new())
    }

    pub fn supports(&self, name: &str) -> Option<u32> {
        self.0.get(name).copied()
    }

    pub fn iter(&self) -> impl Iterator<Item = (&String, &u32)> {
        self.0.iter()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

pub fn peer_relays(agreed: &Agreed) -> bool {
    agreed.supports(RELAY_FEATURE).is_some()
}

pub fn negotiate(local: Option<&Features>, remote: Option<&Features>) -> Agreed {
    let (Some(local), Some(remote)) = (local, remote) else {
        return Agreed::none();
    };
    Agreed(
        local
            .iter()
            .filter_map(|(name, local_version)| {
                remote
                    .get(name)
                    .map(|remote_version| (name.clone(), (*local_version).min(*remote_version)))
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn negotiation_intersects_and_uses_the_lower_version() {
        let local = Features::from([("alpha".into(), 4), ("only-local".into(), 1)]);
        let remote = Features::from([("alpha".into(), 2), ("only-remote".into(), 3)]);
        let agreed = negotiate(Some(&local), Some(&remote));
        assert_eq!(agreed.supports("alpha"), Some(2));
        assert_eq!(agreed.supports("only-local"), None);
        assert_eq!(agreed.supports("only-remote"), None);
    }

    #[test]
    fn absent_and_empty_feature_sets_agree_on_nothing() {
        let local = Features::from([("alpha".into(), 1)]);
        assert!(negotiate(None, Some(&local)).is_empty());
        assert!(negotiate(Some(&local), None).is_empty());
        assert!(negotiate(Some(&Features::new()), Some(&local)).is_empty());
    }

    #[test]
    fn parser_drops_invalid_feature_entries() {
        #[derive(Deserialize)]
        struct CapabilityFeatureBag {
            #[serde(deserialize_with = "deserialize_features")]
            features: Features,
        }
        let parsed: CapabilityFeatureBag = serde_json::from_value(json!({"features": {
            "relay": 1, "bad": "x", "zero": 0, "negative": -1, "fraction": 1.5,
            "": 2, "__proto__": 3, "too-large": 4294967296u64
        }}))
        .unwrap();
        assert_eq!(parsed.features, Features::from([("relay".into(), 1)]));
        let non_object: CapabilityFeatureBag =
            serde_json::from_value(json!({"features": true})).unwrap();
        assert!(non_object.features.is_empty());
    }

    #[test]
    fn relay_is_enabled_only_when_negotiated() {
        let relay1 = Features::from([(RELAY_FEATURE.to_string(), RELAY_VERSION)]);
        let relay3 = Features::from([(RELAY_FEATURE.to_string(), 3)]);

        assert!(!peer_relays(&Agreed::none()));
        assert!(peer_relays(&negotiate(Some(&relay1), Some(&relay1))));
        let agreed = negotiate(Some(&relay1), Some(&relay3));
        assert_eq!(agreed.supports(RELAY_FEATURE), Some(1));
        assert!(peer_relays(&agreed));
        assert!(!peer_relays(&negotiate(
            Some(&Features::new()),
            Some(&relay3)
        )));
        assert!(!peer_relays(&negotiate(None, Some(&relay3))));
        assert_eq!(haruspex_features().get(RELAY_FEATURE), Some(&RELAY_VERSION));
    }

    #[test]
    fn groups_v2_can_still_negotiate_v1() {
        assert_eq!(haruspex_features().get(GROUPS_FEATURE), Some(&2));
        let remote = Features::from([(GROUPS_FEATURE.to_owned(), 1)]);
        let agreed = negotiate(Some(&haruspex_features()), Some(&remote));
        assert_eq!(agreed.supports(GROUPS_FEATURE), Some(1));
    }
}
