//! store caps for a hosted app: fixed limits per live ACL role and a host slot replacement floor.

use serde::Deserialize;

use super::kinds::RelayKindRow;
use super::store::RelayPolicy;
use crate::acl::Role;

const DAY_MS: u64 = 24 * 60 * 60 * 1000;
const MB: u64 = 1000 * 1000;

fn role_limits(role: Role) -> (Option<u64>, u64) {
    match role {
        Role::Root | Role::Admin => (None, 365 * DAY_MS),
        Role::Member => (Some(250 * MB), 365 * DAY_MS),
        Role::Viewer => (Some(25 * MB), 30 * DAY_MS),
        Role::Blocked => (Some(0), 0),
    }
}

// the existing write-key store vectors exercise legacy cap inputs independently of admission.
#[cfg(test)]
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RelayClassRule {
    name: String,
    max_bytes: Option<u64>,
    retention_ms: u64,
}

#[cfg(test)]
impl RelayClassRule {
    fn new(name: &str, max_bytes: Option<u64>, retention_ms: u64) -> Self {
        Self {
            name: name.to_owned(),
            max_bytes,
            retention_ms,
        }
    }
}

/// local policy, like [`RelayPolicy`]; change a field on [`RelayHubPolicy::default`] to adjust.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
#[non_exhaustive]
pub struct RelayHubPolicy {
    /// the least time between two accepted puts to one bound slot.
    pub slot_floor_ms: u64,
    #[cfg(test)]
    classes: Vec<RelayClassRule>,
}

impl Default for RelayHubPolicy {
    fn default() -> Self {
        Self {
            slot_floor_ms: 10 * 60 * 1000,
            #[cfg(test)]
            classes: vec![
                RelayClassRule::new("admin", None, 365 * DAY_MS),
                RelayClassRule::new("member", Some(250 * MB), 365 * DAY_MS),
                RelayClassRule::new("visitor", Some(25 * MB), 30 * DAY_MS),
                RelayClassRule::new("friend", Some(250 * MB), 90 * DAY_MS),
            ],
        }
    }
}

impl RelayHubPolicy {
    pub(crate) fn role_policy(
        &self,
        mut policy: RelayPolicy,
        role: Role,
        write_key: bool,
    ) -> RelayPolicy {
        let (max_bytes, retention_ms) = role_limits(role);
        policy.max_bytes_per_peer = match (policy.max_bytes_per_peer, max_bytes) {
            (Some(host), Some(role)) => Some(host.min(role)),
            (host, role) => host.or(role),
        };
        policy.max_ttl_ms = policy.max_ttl_ms.min(retention_ms);
        if write_key {
            policy = self.floor_policy(policy);
        }
        policy
    }

    /// the hub's write-key floor over the given policy.
    pub(crate) fn floor_policy(&self, mut policy: RelayPolicy) -> RelayPolicy {
        policy.slot_floor_ms = Some(self.slot_floor_ms.max(policy.slot_floor_ms.unwrap_or(0)));
        policy
    }

    #[cfg(test)]
    pub(crate) fn class(&self, name: &str) -> Option<&RelayClassRule> {
        self.classes.iter().find(|class| class.name == name)
    }

    /// the store policy a write-key kind is held under: the class's bytes over everything that
    /// identity handed over and its retention as the longest life when a class applies, the
    /// row's caps alone when none does, and the floor either way.
    #[cfg(test)]
    pub(crate) fn class_policy(
        &self,
        policy: &RelayPolicy,
        row: &RelayKindRow,
        class: Option<&RelayClassRule>,
    ) -> RelayPolicy {
        let row = row_policy(policy, row);
        RelayPolicy {
            max_bytes_per_peer: class.map_or(row.max_bytes_per_peer, |class| class.max_bytes),
            max_ttl_ms: class.map_or(row.max_ttl_ms, |class| {
                row.max_ttl_ms.min(class.retention_ms)
            }),
            slot_floor_ms: Some(self.slot_floor_ms),
            ..row
        }
    }
}

/// host controls for a relay hub; app policy and role lookups live on the resource authority.
#[derive(Clone, Debug, Default)]
pub struct RelayHub {
    pub policy: RelayHubPolicy,
}

/// the store policy for a kind held under its registry row alone.
// assumption (CHAT): the relay policy is shaped for the friend kinds and has no per-kind
// overrides yet, so a sealed kind is held under its row's caps; the store counts per peer and per
// target over every kind, so the per-kind counts are the caller's and the store's are lifted.
pub fn row_policy(policy: &RelayPolicy, row: &RelayKindRow) -> RelayPolicy {
    RelayPolicy {
        max_per_peer: row.caps.max_items_per_peer.unwrap_or(u64::MAX),
        max_per_target: u64::MAX,
        max_payload_bytes: row.caps.max_payload_bytes,
        max_ttl_ms: row.caps.max_ttl_ms,
        max_bytes_per_target: None,
        ..policy.clone()
    }
}
