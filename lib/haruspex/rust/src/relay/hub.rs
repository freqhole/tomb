//! a relay's hub policy (plan 3.14): whether it answers as a friend relay or a hub, the floor
//! between two replacements of one backup slot, and the class table a write-key kind is held
//! under. policy data only, applied when the relay can name the storing identity's class; the
//! class itself comes from the app's [`RelayClassify`] hook, never from anything the hub learns
//! on the wire.

use std::sync::Arc;

use serde::Deserialize;

use super::kinds::RelayKindRow;
use super::store::RelayPolicy;
use crate::identity::PeerKey;

const DAY_MS: u64 = 24 * 60 * 60 * 1000;
const MB: u64 = 1000 * 1000;

/// names the class of a storing identity; `None`: the hub does not know it.
pub type RelayClassify = Arc<dyn Fn(&PeerKey) -> Option<String> + Send + Sync>;

/// what `relay-limits` names this relay as.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum RelayMode {
    /// holds only for live friends, every one of them under the `friend` class.
    #[default]
    Friend,
    /// holds write-key kinds for anyone, under the class its hook names.
    Hub,
}

/// one class row: how many payload bytes one identity may have held, and how long an item it
/// stores lives without a newer put.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct RelayClassRule {
    pub name: String,
    /// `None`: no byte cap.
    pub max_bytes: Option<u64>,
    pub retention_ms: u64,
}

impl RelayClassRule {
    pub fn new(name: &str, max_bytes: Option<u64>, retention_ms: u64) -> Self {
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
    pub mode: RelayMode,
    /// the least time between two accepted puts to one bound slot.
    pub slot_floor_ms: u64,
    /// a class missing here (`unknown` among them) holds nothing.
    pub classes: Vec<RelayClassRule>,
}

impl Default for RelayHubPolicy {
    // assumption (CHAT): the owner's class defaults (admin unlimited for a year, member 250 MB
    // for a year, visitor 25 MB for 30 days, a friend relay 250 MB for 3 months, unknown none)
    // override the plan card's numbers; the floor is the plan's 10 minutes.
    fn default() -> Self {
        Self {
            mode: RelayMode::Friend,
            slot_floor_ms: 10 * 60 * 1000,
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
    pub fn class(&self, name: &str) -> Option<&RelayClassRule> {
        self.classes.iter().find(|class| class.name == name)
    }

    /// the store policy a write-key kind is held under: the class's bytes over everything that
    /// identity handed over and its retention as the longest life when a class applies, the
    /// row's caps alone when none does, and the floor either way.
    pub fn class_policy(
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

/// a relay's hub policy and the hook naming a storing identity's class.
#[derive(Clone, Default)]
pub struct RelayHub {
    pub policy: RelayHubPolicy,
    /// `None`: the relay cannot name anyone's class. a friend relay then holds every friend
    /// under `friend`, and a hub holds under the kind's row only.
    pub classify: Option<RelayClassify>,
}

impl std::fmt::Debug for RelayHub {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("RelayHub")
            .field("policy", &self.policy)
            .field("classify", &self.classify.is_some())
            .finish()
    }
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
