use std::{
    collections::{BTreeMap, BTreeSet},
    fmt,
};

use serde::{de, Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};

use crate::{
    acl::ResourcePolicy,
    peer::SettingLocks,
    social::{SocialLimitName, SocialLimits, UnixMillis},
    version::{parse_policy, AgentInfo, Semver, VersionPolicy},
};

use super::CastName;

mod compose;
#[cfg(test)]
mod tests;

pub use compose::{Variation, VARIATIONS};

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
    /// names a known bug the scenario reproduces: the runner expects it to fail.
    #[serde(default, rename = "knownBug")]
    pub known_bug: Option<String>,
    /// variations a runner also tries after the plain scenario.
    #[serde(default, deserialize_with = "variations")]
    pub variations: Vec<String>,
}

impl Scenario {
    pub fn new(name: impl Into<String>, cast: Vec<CastName>, steps: Vec<ScenarioStep>) -> Self {
        Self {
            name: name.into(),
            cast,
            steps,
            peers: None,
            policy: None,
            known_bug: None,
            variations: Vec::new(),
        }
    }

    /// the scenario's own variations, then those named in the `HARUSPEX_VARIATIONS` environment
    /// variable (comma separated), without repeats. panics on an unknown name in the variable.
    pub fn variations_to_run(&self) -> Vec<&'static Variation> {
        let extra = std::env::var("HARUSPEX_VARIATIONS").unwrap_or_default();
        let mut names: Vec<&str> = self.variations.iter().map(String::as_str).collect();
        for name in extra
            .split(',')
            .map(str::trim)
            .filter(|name| !name.is_empty())
        {
            if !names.contains(&name) {
                names.push(name);
            }
        }
        names
            .into_iter()
            .map(|name| {
                compose::variation(name)
                    .unwrap_or_else(|| panic!("unknown variation {name} in HARUSPEX_VARIATIONS"))
            })
            .collect()
    }

    /// what a runner reports for a run that ended in `failure`: a labelled scenario must fail, and a
    /// pass means the bug is fixed and the label has to go.
    pub fn judge(&self, failure: Option<String>) -> Option<String> {
        match (&self.known_bug, failure) {
            (None, failure) => failure,
            (Some(_), Some(_)) => None,
            (Some(bug), None) => Some(format!(
                "passes but is labelled known bug {bug:?}: remove the label"
            )),
        }
    }
}

/// parses the shared JSON format, rejecting unrecognized scenario, setup and step fields.
pub fn parse_scenario(input: &str) -> serde_json::Result<Scenario> {
    let raw: Value = serde_json::from_str(input)?;
    if raw.get("use").is_some() {
        return from_expanded(compose::expand(raw).map_err(de::Error::custom)?);
    }
    let mut json = serde_json::Deserializer::from_str(input);
    let Object(scenario) = Object::deserialize(&mut json)?;
    json.end()?;
    validate_cast(&scenario).map_err(de::Error::custom)?;
    Ok(scenario)
}

/// the scenario JSON with its `use` blocks spelled out, as a runner without block support reads it.
pub fn expand_scenario(input: &str) -> serde_json::Result<Value> {
    compose::expand(serde_json::from_str(input)?).map_err(de::Error::custom)
}

/// parses a scenario and applies one supported variation (see [`VARIATIONS`]); the inner `Err`
/// is the reason a runner prints when it skips the variation (it does not fit the cast, or the
/// older peer's own fault alters a field the older wire form does not send).
pub fn vary_scenario(
    input: &str,
    variation: &str,
) -> serde_json::Result<Result<Scenario, &'static str>> {
    parse_scenario(input)?;
    match compose::apply(variation, expand_scenario(input)?).map_err(de::Error::custom)? {
        Ok(varied) => from_expanded(varied).map(Ok),
        Err(reason) => Ok(Err(reason)),
    }
}

fn from_expanded(value: Value) -> serde_json::Result<Scenario> {
    let Object(scenario) = Object::deserialize(value)?;
    validate_cast(&scenario).map_err(de::Error::custom)?;
    Ok(scenario)
}

fn variations<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<String>, D::Error> {
    let names = Vec::<String>::deserialize(deserializer)?;
    for (index, name) in names.iter().enumerate() {
        if compose::variation(name).is_none() {
            return Err(de::Error::custom(format!("unknown variation {name}")));
        }
        if names[..index].contains(name) {
            return Err(de::Error::custom(format!(
                "variation {name} is listed twice"
            )));
        }
    }
    Ok(names)
}

fn validate_cast(scenario: &Scenario) -> Result<(), String> {
    let declared: BTreeSet<_> = scenario.cast.iter().copied().collect();
    if declared.len() != scenario.cast.len() {
        return Err("duplicate scenario cast address".into());
    }
    for &address in &scenario.cast {
        if let Some((_, device)) = address.as_str().split_once('.') {
            if !scenario
                .peers
                .as_ref()
                .and_then(|peers| peers.get(&address))
                .is_some_and(|setup| {
                    setup.identity == Some(address.identity())
                        && setup.device.as_deref() == Some(device)
                })
            {
                return Err(format!(
                    "missing or mismatched device setup for {}",
                    address.as_str()
                ));
            }
        }
    }
    for address in scenario.steps.iter().filter_map(|step| match step {
        ScenarioStep::Do { peer, .. } | ScenarioStep::Expect { peer, .. } => Some(peer),
        ScenarioStep::Offline { offline } => Some(offline),
        ScenarioStep::Online { online } => Some(online),
        ScenarioStep::Restart { restart } => Some(restart),
        ScenarioStep::Settle { .. } | ScenarioStep::Advance { .. } => None,
    }) {
        if !declared.contains(address) {
            return Err(format!(
                "undeclared scenario cast address {}",
                address.as_str()
            ));
        }
    }
    Ok(())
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
    crate::testing::world::duration::parse_duration(text)
}

/// inputs to a host's peer builder, not effects applied by the runner.
#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum ScenarioApp {
    Name(String),
    WithRelay { name: String, relay: CastName },
}

impl ScenarioApp {
    pub fn name(&self) -> &str {
        match self {
            Self::Name(name) => name,
            Self::WithRelay { name, .. } => name,
        }
    }

    pub fn relay(&self) -> Option<CastName> {
        match self {
            Self::Name(_) => None,
            Self::WithRelay { relay, .. } => Some(*relay),
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[non_exhaustive]
pub struct PeerSetup {
    #[serde(default, deserialize_with = "present")]
    pub identity: Option<CastName>,
    #[serde(default, deserialize_with = "present")]
    pub device: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub linked: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    pub knows: Option<Vec<CastName>>,
    #[serde(default, deserialize_with = "sync")]
    pub sync: Option<SyncSetup>,
    #[serde(default, deserialize_with = "agent")]
    pub agent: Option<AgentInfo>,
    #[serde(default, deserialize_with = "features")]
    pub features: Option<BTreeMap<String, i64>>,
    #[serde(default)]
    pub apps: BTreeMap<String, ScenarioApp>,
    /// app namespaces the peer shows friends in its profile; others learn them only as friends.
    #[serde(default)]
    pub disclosed_apps: Vec<String>,
    #[serde(default)]
    pub resource_policies: BTreeMap<String, ResourcePolicy>,
    #[serde(default)]
    pub blocked_resources: BTreeMap<String, Vec<CastName>>,
    #[serde(default)]
    pub removed_resources: BTreeMap<String, Vec<CastName>>,
    #[serde(default, deserialize_with = "present")]
    pub previous: Option<bool>,
    /// the peer speaks a newer wire form: every frame carries a field (and its hello a feature)
    /// this release does not know, and a message kind it does not know goes ahead of each
    /// friend message.
    #[serde(default, deserialize_with = "present")]
    pub newer: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    pub sends: Option<Sends>,
    #[serde(default, deserialize_with = "present")]
    pub hosted_relay_apps: Option<Vec<String>>,
    #[serde(default, deserialize_with = "present")]
    pub reachability: Option<ScenarioReachability>,
    #[serde(default)]
    pub locks: SettingLocks,
    #[serde(default, deserialize_with = "present")]
    pub alters: Option<Alters>,
    #[serde(default, deserialize_with = "present")]
    pub accepts_vouched_by: Option<CastName>,
    #[serde(default, deserialize_with = "present")]
    pub notice: Option<Fields>,
    /// the app's limits (`PeerOptions::limits`), before they are clamped to the policy bounds.
    #[serde(default, deserialize_with = "limits")]
    pub limits: Option<SocialLimits>,
    /// the app id a linked device states in its private appearance (`PeerSyncOptions::app`).
    #[serde(default, deserialize_with = "present")]
    pub app: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[non_exhaustive]
pub struct SyncSetup {
    pub identity: CastName,
    #[serde(default, deserialize_with = "present")]
    pub members: Option<Vec<CastName>>,
    #[serde(default, deserialize_with = "present")]
    pub siblings: Option<Vec<CastName>>,
    #[serde(default, deserialize_with = "present")]
    pub clock_ahead_ms: Option<UnixMillis>,
    #[serde(default, deserialize_with = "present")]
    pub edges: Option<usize>,
    #[serde(default, deserialize_with = "present")]
    pub idb: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    pub platform: Option<String>,
}

fn sync<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<SyncSetup>, D::Error> {
    let Object(setup): Object<SyncSetup> = Object::deserialize(deserializer)?;
    if setup.edges.is_some_and(|edges| edges > 2_000) {
        return Err(de::Error::custom("sync edge count must be at most 2,000"));
    }
    if setup.platform.as_deref().is_some_and(|platform| {
        !matches!(
            platform,
            "web" | "desktop" | "android" | "ios" | "server" | "other"
        )
    }) {
        return Err(de::Error::custom("unsupported sync platform"));
    }
    Ok(Some(setup))
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Sends {
    Unsigned,
    UnsignedFirstRetry,
    TamperedDeadline,
    VouchedClaim,
    MalformedApps,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ScenarioReachability {
    Open,
    Friends,
    Nobody,
    Default,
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

fn limits<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<SocialLimits>, D::Error> {
    BTreeMap::<String, f64>::deserialize(deserializer)?
        .into_iter()
        .map(|(name, value)| {
            SocialLimitName::parse(&name)
                .map(|limit| (limit, value))
                .ok_or_else(|| de::Error::custom(format!("unknown limit {name}")))
        })
        .collect::<Result<Vec<_>, _>>()
        .map(|overrides| Some(SocialLimits::resolve(overrides)))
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
