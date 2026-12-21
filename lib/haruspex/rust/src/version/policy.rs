//! the version policy and the pure function that judges a peer against it.
//!
//! a policy is data owned by the app or the user. haruspex evaluates it and reports a verdict;
//! it never cuts anyone off on its own. there is no clock here: `until` is returned as given and
//! the caller compares it with the time.

use std::collections::HashSet;

use serde::Serialize;
use serde_json::{Map, Value};
use thiserror::Error;

use crate::protocol::Agreed;

use super::agent::{AgentInfo, MAX_AGENT_NAME_BYTES};
use super::semver::{Semver, VersionRange};

/// the largest time value a policy may carry, the same bound as other millisecond timestamps.
const MAX_UNTIL: u64 = (1 << 53) - 1;

#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("invalid version policy: {0}")]
pub struct PolicyError(String);

fn invalid(reason: impl Into<String>) -> PolicyError {
    PolicyError(reason.into())
}

/// what to do with a peer that reports no usable agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum OnUnknown {
    Allow,
    Deny,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeprecatedRange {
    pub range: VersionRange,
    pub reason: Option<String>,
    /// when the policy owner expects to raise the minimum; returned as given.
    pub until: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PolicyRule {
    pub agent: String,
    pub min: Option<Semver>,
    pub reason: Option<String>,
    pub deprecated: Vec<DeprecatedRange>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VersionPolicy {
    pub on_unknown: OnUnknown,
    pub rules: Vec<PolicyRule>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum Verdict {
    Ok,
    Deprecated {
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        until: Option<u64>,
    },
    UpdateRequired {
        min: Semver,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    Unknown {
        action: OnUnknown,
    },
}

fn optional_text(object: &Map<String, Value>, key: &str) -> Result<Option<String>, PolicyError> {
    match object.get(key) {
        None => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.clone())),
        Some(_) => Err(invalid(format!("{key} must be a string"))),
    }
}

fn version_field(object: &Map<String, Value>, key: &str) -> Result<Semver, PolicyError> {
    let text = object
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| invalid(format!("{key} must be a version string")))?;
    Semver::parse(text).map_err(|error| invalid(format!("{key}: {error}")))
}

fn parse_range(value: &Value) -> Result<DeprecatedRange, PolicyError> {
    let object = value
        .as_object()
        .ok_or_else(|| invalid("a deprecated range must be an object"))?;
    let range = VersionRange::new(version_field(object, "from")?, version_field(object, "to")?)
        .map_err(|error| invalid(error.to_string()))?;
    let until = match object.get("until") {
        None => None,
        Some(value) => Some(
            value
                .as_u64()
                .filter(|until| *until <= MAX_UNTIL)
                .ok_or_else(|| invalid("until must be a non-negative integer time"))?,
        ),
    };
    Ok(DeprecatedRange {
        range,
        reason: optional_text(object, "reason")?,
        until,
    })
}

fn parse_rule(value: &Value) -> Result<PolicyRule, PolicyError> {
    let object = value
        .as_object()
        .ok_or_else(|| invalid("a rule must be an object"))?;
    let agent = object
        .get("agent")
        .and_then(Value::as_str)
        .filter(|name| !name.is_empty() && name.len() <= MAX_AGENT_NAME_BYTES)
        .ok_or_else(|| invalid("a rule agent must be 1 to 64 bytes"))?;
    let min = match object.get("min") {
        None => None,
        Some(_) => Some(version_field(object, "min")?),
    };
    let deprecated = match object.get("deprecated") {
        None => Vec::new(),
        Some(Value::Array(ranges)) => ranges.iter().map(parse_range).collect::<Result<_, _>>()?,
        Some(_) => return Err(invalid("deprecated must be an array")),
    };
    Ok(PolicyRule {
        agent: agent.to_owned(),
        min,
        reason: optional_text(object, "reason")?,
        deprecated,
    })
}

/// reads and validates a policy from json: every version must parse, every range must be
/// non-empty and each agent may have one rule.
pub fn parse_policy(value: &Value) -> Result<VersionPolicy, PolicyError> {
    let object = value
        .as_object()
        .ok_or_else(|| invalid("a policy must be an object"))?;
    let on_unknown = match object.get("onUnknown").and_then(Value::as_str) {
        Some("allow") => OnUnknown::Allow,
        Some("deny") => OnUnknown::Deny,
        _ => return Err(invalid("onUnknown must be allow or deny")),
    };
    let Some(Value::Array(rules)) = object.get("rules") else {
        return Err(invalid("rules must be an array"));
    };
    let rules = rules
        .iter()
        .map(parse_rule)
        .collect::<Result<Vec<_>, _>>()?;
    let mut seen = HashSet::new();
    if !rules.iter().all(|rule| seen.insert(rule.agent.as_str())) {
        return Err(invalid("an agent has more than one rule"));
    }
    Ok(VersionPolicy { on_unknown, rules })
}

/// judges a peer. below `min` is update-required, a listed range is deprecated (the first
/// match wins), an agent the policy does not name is ok, and no agent follows `on_unknown`.
/// the agreed features do not change a verdict: an agent is never authority, so anything a
/// version must prevent is enforced by a feature or by the receiver's own checks.
pub fn evaluate_peer(
    agent: Option<&AgentInfo>,
    _features: &Agreed,
    policy: &VersionPolicy,
) -> Verdict {
    let Some(agent) = agent else {
        return Verdict::Unknown {
            action: policy.on_unknown,
        };
    };
    let Some(rule) = policy.rules.iter().find(|rule| rule.agent == agent.name()) else {
        return Verdict::Ok;
    };
    if let Some(min) = rule.min.as_ref().filter(|min| agent.version() < *min) {
        return Verdict::UpdateRequired {
            min: min.clone(),
            reason: rule.reason.clone(),
        };
    }
    match rule
        .deprecated
        .iter()
        .find(|entry| entry.range.contains(agent.version()))
    {
        Some(entry) => Verdict::Deprecated {
            reason: entry.reason.clone(),
            until: entry.until,
        },
        None => Verdict::Ok,
    }
}
