use super::super::registry::{decode_core, encode_core, KindEntry};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::collections::BTreeMap;

use crate::protocol::features::{deserialize_features, Features};
use crate::version::{deserialize_agent, AgentInfo};

pub(crate) const HEARTBEAT: KindEntry =
    KindEntry::new("heartbeat", false, 1, decode_core, encode_core);
pub(crate) const OFFLINE_ANNOUNCEMENT: KindEntry =
    KindEntry::new("offline-announcement", false, 1, decode_core, encode_core);
pub(crate) const HELLO: KindEntry = KindEntry::new("hello", true, 1, decode_core, encode_core);
pub(crate) const HELLO_OK: KindEntry =
    KindEntry::new("hello-ok", false, 1, decode_core, encode_core);
pub(crate) const ERROR: KindEntry = KindEntry::new("error", false, 1, decode_core, encode_core);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Capabilities {
    pub browse: BrowseCapability,
    #[serde(
        default,
        skip_serializing_if = "BTreeMap::is_empty",
        deserialize_with = "deserialize_features"
    )]
    pub features: Features,
    /// who is on the other end, for user experience and policy; self-reported, so never for
    /// authorization. a malformed agent reads as absent.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_agent"
    )]
    pub agent: Option<AgentInfo>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_profile_revision"
    )]
    pub profile_revision: Option<String>,
}

impl Capabilities {
    pub fn new(browse: BrowseCapability) -> Self {
        Self {
            browse,
            features: Features::new(),
            agent: None,
            profile_revision: None,
        }
    }

    pub fn with_feature(mut self, name: impl Into<String>, version: u32) -> Self {
        self.features.insert(name.into(), version);
        self
    }

    pub fn with_agent(mut self, agent: AgentInfo) -> Self {
        self.agent = Some(agent);
        self
    }
}

fn deserialize_profile_revision<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(value
        .as_str()
        .filter(|revision| {
            revision.len() == 64
                && revision
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
        .map(str::to_owned))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum BrowseCapability {
    Public,
    Knock,
}

impl Serialize for BrowseCapability {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        serializer.serialize_str(match self {
            Self::Public => "public",
            Self::Knock => "knock",
        })
    }
}

impl<'de> Deserialize<'de> for BrowseCapability {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let value = String::deserialize(deserializer)?;
        Ok(match value.as_str() {
            "public" => Self::Public,
            "knock" => Self::Knock,
            _ => Self::Knock,
        })
    }
}

#[cfg(test)]
#[test]
fn malformed_profile_revision_is_ignored() {
    use serde_json::{from_value, json, to_value};

    let revision = "ab01".repeat(16);
    let capabilities: Capabilities = from_value(json!({
        "browse": "knock", "profileRevision": revision,
    }))
    .unwrap();
    assert_eq!(
        capabilities.profile_revision.as_deref(),
        Some(revision.as_str())
    );
    for invalid in [
        json!({}),
        json!(false),
        json!(revision.to_uppercase()),
        json!(&revision[..63]),
    ] {
        let capabilities: Capabilities = from_value(json!({
            "browse": "knock", "profileRevision": invalid,
        }))
        .unwrap();
        assert!(to_value(capabilities)
            .unwrap()
            .get("profileRevision")
            .is_none());
    }
}
