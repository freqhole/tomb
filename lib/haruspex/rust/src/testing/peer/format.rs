use std::{collections::BTreeMap, fmt};

use serde::{de, Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};

use crate::{
    social::{UnixMillis, MAX_UNIX_MILLIS},
    version::{parse_policy, AgentInfo, Semver, VersionPolicy},
};

use super::CastName;

#[cfg(test)]
mod tests;

pub type Fields = Map<String, Value>;

/// a portable scenario with optional declarations for the host that builds its peers.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
#[non_exhaustive]
pub struct Scenario {
    pub name: String,
    pub cast: Vec<CastName>,
    #[serde(default, deserialize_with = "peers")]
    pub peers: Option<BTreeMap<CastName, PeerSetup>>,
    #[serde(default, deserialize_with = "policy")]
    pub policy: Option<VersionPolicy>,
    #[serde(deserialize_with = "steps")]
    pub steps: Vec<ScenarioStep>,
}

impl Scenario {
    pub fn new(name: impl Into<String>, cast: Vec<CastName>, steps: Vec<ScenarioStep>) -> Self {
        Self {
            name: name.into(),
            cast,
            steps,
            peers: None,
            policy: None,
        }
    }
}

/// parses the shared JSON format, rejecting unrecognized scenario, setup and step fields.
pub fn parse_scenario(input: &str) -> serde_json::Result<Scenario> {
    let mut json = serde_json::Deserializer::from_str(input);
    let Object(scenario) = Object::deserialize(&mut json)?;
    json.end()?;
    Ok(scenario)
}

/// one step in the shared JSON format. command arguments and expectation fields are open.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
#[non_exhaustive]
pub enum ScenarioStep {
    Do {
        peer: CastName,
        #[serde(rename = "do")]
        command: String,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        args: Option<Fields>,
    },
    Expect {
        peer: CastName,
        expect: Fields,
    },
    Settle {
        settle: Settle,
    },
    Advance {
        advance: Advance,
    },
    Offline {
        offline: CastName,
    },
    Online {
        online: CastName,
    },
    Restart {
        restart: CastName,
    },
}

/// the literal `true` in a settle step.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(try_from = "bool", into = "bool")]
pub struct Settle;

impl TryFrom<bool> for Settle {
    type Error = &'static str;

    fn try_from(value: bool) -> Result<Self, Self::Error> {
        value.then_some(Self).ok_or("settle must be true")
    }
}

impl From<Settle> for bool {
    fn from(_: Settle) -> Self {
        true
    }
}

/// a validated duration that keeps its original spelling in reports.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct Advance {
    text: String,
    millis: i64,
}

impl Advance {
    pub fn millis(&self) -> i64 {
        self.millis
    }
}

impl TryFrom<String> for Advance {
    type Error = String;

    fn try_from(text: String) -> Result<Self, Self::Error> {
        let millis = parse_duration(&text)?;
        Ok(Self { text, millis })
    }
}

impl From<Advance> for String {
    fn from(value: Advance) -> Self {
        value.text
    }
}

/// accepts only positive integer durations in seconds, minutes, hours or days.
pub fn parse_duration(text: &str) -> Result<i64, String> {
    fn millis(text: &str) -> Option<i64> {
        let (digits, unit) = text.split_at_checked(text.len().checked_sub(1)?)?;
        let factor = match unit {
            "s" => 1_000,
            "m" => 60_000,
            "h" => 3_600_000,
            "d" => 86_400_000,
            _ => return None,
        };
        if !matches!(digits.as_bytes().first(), Some(b'1'..=b'9'))
            || !digits.bytes().all(|byte| byte.is_ascii_digit())
        {
            return None;
        }
        digits
            .parse::<i64>()
            .ok()?
            .checked_mul(factor)
            .filter(|&ms| ms <= MAX_UNIX_MILLIS)
    }

    millis(text).ok_or_else(|| format!("invalid scenario duration: {text}"))
}

/// inputs to a host's peer builder, not effects applied by the runner.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[non_exhaustive]
pub struct PeerSetup {
    #[serde(default, deserialize_with = "agent")]
    pub agent: Option<AgentInfo>,
    #[serde(default, deserialize_with = "features")]
    pub features: Option<BTreeMap<String, i64>>,
    #[serde(default, deserialize_with = "present")]
    pub previous: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    pub sends: Option<Sends>,
    #[serde(default, deserialize_with = "present")]
    pub relays: Option<Vec<CastName>>,
    #[serde(default, deserialize_with = "present")]
    pub reachability: Option<ScenarioReachability>,
    #[serde(default, deserialize_with = "present")]
    pub holds: Option<Holds>,
    #[serde(default, deserialize_with = "present")]
    pub alters: Option<Alters>,
    #[serde(default, deserialize_with = "present")]
    pub accepts_vouched_by: Option<CastName>,
    #[serde(default, deserialize_with = "present")]
    pub notice: Option<Fields>,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Sends {
    Unsigned,
    TamperedDeadline,
    VouchedClaim,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ScenarioReachability {
    Open,
    Friends,
    Nobody,
    Default,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Holds {
    Friends,
    Nobody,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Alters {
    Payload,
    Expiry,
}

fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

fn policy<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<VersionPolicy>, D::Error> {
    parse_policy(&Value::deserialize(deserializer)?)
        .map(Some)
        .map_err(de::Error::custom)
}

fn steps<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<ScenarioStep>, D::Error> {
    Ok(Vec::<Object<ScenarioStep>>::deserialize(deserializer)?
        .into_iter()
        .map(|Object(step)| step)
        .collect())
}

fn peers<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<BTreeMap<CastName, PeerSetup>>, D::Error> {
    let peers = BTreeMap::<CastName, Object<PeerSetup>>::deserialize(deserializer)?;
    Ok(Some(
        peers
            .into_iter()
            .map(|(name, Object(setup))| (name, setup))
            .collect(),
    ))
}

fn agent<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<AgentInfo>, D::Error> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Agent {
        name: String,
        version: String,
    }

    let Object(Agent { name, version }) = Object::deserialize(deserializer)?;
    let version = Semver::parse(&version).map_err(de::Error::custom)?;
    AgentInfo::new(name, version)
        .map(Some)
        .map_err(de::Error::custom)
}

fn features<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<BTreeMap<String, i64>>, D::Error> {
    BTreeMap::<String, UnixMillis>::deserialize(deserializer)?
        .into_iter()
        .map(|(name, version)| {
            if version.get() == 0 {
                return Err(de::Error::custom(
                    "feature versions must be positive integers",
                ));
            }
            Ok((name, version.get()))
        })
        .collect::<Result<_, _>>()
        .map(Some)
}

struct Object<T>(T);

impl<'de, T: Deserialize<'de>> Deserialize<'de> for Object<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visitor<T>(std::marker::PhantomData<T>);

        impl<'de, T: Deserialize<'de>> de::Visitor<'de> for Visitor<T> {
            type Value = Object<T>;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a JSON object")
            }

            fn visit_map<M: de::MapAccess<'de>>(self, map: M) -> Result<Object<T>, M::Error> {
                T::deserialize(de::value::MapAccessDeserializer::new(map)).map(Object)
            }
        }

        deserializer.deserialize_map(Visitor(std::marker::PhantomData))
    }
}
