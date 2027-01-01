//! the relay kinds registry: one row per kind a relay holds, with the default caps as data.
//! a kind with no row is refused `kind_not_allowed`. an operator or app overrides a row's caps
//! through its relay policy; the numbers here are defaults, never protocol constants. the ts
//! twin is `ts/src/seal/kinds.ts`, pinned to this file by `fixtures/relay/v2/kinds.json`.

use serde::Serialize;

const KIB: u64 = 1024;
const MIB: u64 = 1024 * KIB;
const DAY_MS: u64 = 24 * 60 * 60 * 1000;
pub(crate) const MAX_BACKUP_PAYLOAD_BYTES: u64 = 10 * MIB;

/// how held items of a kind wait for their target.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum RelayDelivery {
    Queue,
    /// one item per `(target, slot)`, replaced by the next put.
    Slot,
    QueueOrSlot,
}

/// which target form a kind accepts; any other form is refused `target_not_allowed`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum RelayTargetForm {
    Identity,
    Device,
    Locator,
}

/// whether an app role suffices or an additional write-key proof is required.
/// the existing registry names are retained for the shared codec.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum RelayHandOver {
    Friends,
    /// the authenticated app member must also prove control of the slot's write key.
    WriteKeyOnHub,
    /// any authenticated applicant, with the target authority's signed delegation to this hub
    /// for the named app; it needs no app role and gains none.
    Applicant,
}

impl RelayHandOver {
    pub(crate) fn requires_write_key(self) -> bool {
        self == Self::WriteKeyOnHub
    }
}

/// default caps for one kind; `None` leaves only the relay-wide caps.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct RelayKindCaps {
    pub max_payload_bytes: u64,
    /// `None`: the deadline signed inside the payload (the friend kinds).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_ttl_ms: Option<u64>,
    pub max_ttl_ms: u64,
    pub max_items_per_target: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_bytes_per_target: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_items_per_peer: Option<u64>,
    /// the bytes all items of this kind may take together, so one kind cannot evict another.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pool_bytes: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct RelayKindRow {
    pub kind: &'static str,
    /// the suites a put may name; any other is refused `suite_not_allowed`.
    pub suites: &'static [&'static str],
    pub delivery: RelayDelivery,
    pub target: RelayTargetForm,
    pub hand_over: RelayHandOver,
    pub caps: RelayKindCaps,
}

const FRIEND_CAPS: RelayKindCaps = RelayKindCaps {
    max_payload_bytes: 16 * KIB,
    default_ttl_ms: None,
    max_ttl_ms: 60 * DAY_MS,
    max_items_per_target: 20,
    max_bytes_per_target: None,
    max_items_per_peer: Some(50),
    pool_bytes: None,
};

const fn friend_row(kind: &'static str) -> RelayKindRow {
    RelayKindRow {
        kind,
        suites: &["none"],
        delivery: RelayDelivery::Queue,
        target: RelayTargetForm::Identity,
        hand_over: RelayHandOver::Friends,
        caps: FRIEND_CAPS,
    }
}

pub static RELAY_KINDS: &[RelayKindRow] = &[
    friend_row("haruspex:friend-request"),
    friend_row("haruspex:friend-outcome"),
    RelayKindRow {
        kind: "haruspex:mls",
        suites: &["mls-1", "mls-pq-1"],
        delivery: RelayDelivery::Queue,
        target: RelayTargetForm::Device,
        hand_over: RelayHandOver::Friends,
        caps: RelayKindCaps {
            max_payload_bytes: 64 * KIB,
            default_ttl_ms: Some(30 * DAY_MS),
            max_ttl_ms: 60 * DAY_MS,
            max_items_per_target: 500,
            max_bytes_per_target: Some(8 * MIB),
            max_items_per_peer: Some(1000),
            pool_bytes: Some(64 * MIB),
        },
    },
    RelayKindRow {
        kind: "haruspex:app",
        suites: &["hpke-1", "hpke-pq-1"],
        delivery: RelayDelivery::QueueOrSlot,
        target: RelayTargetForm::Device,
        hand_over: RelayHandOver::Friends,
        caps: RelayKindCaps {
            max_payload_bytes: 64 * KIB,
            default_ttl_ms: Some(14 * DAY_MS),
            max_ttl_ms: 60 * DAY_MS,
            max_items_per_target: 100,
            max_bytes_per_target: Some(4 * MIB),
            max_items_per_peer: None,
            pool_bytes: None,
        },
    },
    RelayKindRow {
        kind: "haruspex:backup",
        suites: &["key-1"],
        delivery: RelayDelivery::Slot,
        target: RelayTargetForm::Locator,
        hand_over: RelayHandOver::WriteKeyOnHub,
        caps: RelayKindCaps {
            max_payload_bytes: MAX_BACKUP_PAYLOAD_BYTES,
            default_ttl_ms: Some(90 * DAY_MS),
            max_ttl_ms: 365 * DAY_MS,
            max_items_per_target: 1,
            max_bytes_per_target: None,
            max_items_per_peer: None,
            pool_bytes: Some(256 * MIB),
        },
    },
    RelayKindRow {
        kind: "haruspex:admission",
        suites: &["x25519-hkdf-sha256-aes128gcm"],
        delivery: RelayDelivery::Queue,
        target: RelayTargetForm::Identity,
        hand_over: RelayHandOver::Applicant,
        caps: RelayKindCaps {
            max_payload_bytes: 16 * KIB,
            default_ttl_ms: None,
            max_ttl_ms: 30 * DAY_MS,
            max_items_per_target: 200,
            max_bytes_per_target: None,
            // the store counts 4 per applicant identity per app instead.
            max_items_per_peer: None,
            pool_bytes: None,
        },
    },
];

pub fn relay_kind(kind: &str) -> Option<&'static RelayKindRow> {
    RELAY_KINDS.iter().find(|row| row.kind == kind)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relay_kinds_match_the_shared_fixture() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../fixtures/relay/v2/kinds.json")).unwrap();
        assert_eq!(serde_json::to_value(RELAY_KINDS).unwrap(), fixture["kinds"]);
        assert_eq!(
            relay_kind("haruspex:mls").map(|row| row.kind),
            Some("haruspex:mls")
        );
        assert!(relay_kind("haruspex:anything").is_none());
        for row in RELAY_KINDS {
            assert!(row
                .caps
                .default_ttl_ms
                .is_none_or(|ttl| ttl <= row.caps.max_ttl_ms));
        }
    }
}
