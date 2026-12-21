//! release versions and deprecation policy: strict semver, the agent a peer reports, and the
//! pure function that judges a peer against a policy.

mod agent;
mod policy;
mod semver;
#[cfg(test)]
mod tests;

pub use agent::{deserialize_agent, parse_agent, AgentInfo, MAX_AGENT_NAME_BYTES};
pub use policy::{
    evaluate_peer, parse_policy, DeprecatedRange, OnUnknown, PolicyError, PolicyRule, Verdict,
    VersionPolicy,
};
pub use semver::{Semver, VersionError, VersionRange, MAX_VERSION_BYTES};
