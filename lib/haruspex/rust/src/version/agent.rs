//! the release identity a peer reports in `capabilities.agent`: an app name and a semver.
//!
//! the agent is self-reported and spoofable. it is for user experience and policy, never for
//! authorization. a missing or malformed agent is simply absent; it is never an error.

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

use super::semver::{Semver, VersionError};

/// the longest accepted agent name in bytes.
pub const MAX_AGENT_NAME_BYTES: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AgentInfo {
    name: String,
    version: Semver,
}

impl AgentInfo {
    pub fn new(name: impl Into<String>, version: Semver) -> Result<Self, VersionError> {
        let name = name.into();
        if name.is_empty() || name.len() > MAX_AGENT_NAME_BYTES {
            return Err(VersionError::BadAgentName);
        }
        Ok(Self { name, version })
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn version(&self) -> &Semver {
        &self.version
    }
}

/// reads an agent from any json value; anything malformed is `None`.
pub fn parse_agent(value: &Value) -> Option<AgentInfo> {
    let object = value.as_object()?;
    let version = Semver::parse(object.get("version")?.as_str()?).ok()?;
    AgentInfo::new(object.get("name")?.as_str()?, version).ok()
}

/// tolerant decoding for an optional `agent` field: malformed input is absent, never an error.
pub fn deserialize_agent<'de, D>(deserializer: D) -> Result<Option<AgentInfo>, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(parse_agent(&Value::deserialize(deserializer)?))
}
