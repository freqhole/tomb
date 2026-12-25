//! the backup control record (contracts 4.4): the write key seed, the last accepted `seq`, and
//! where each slot's bundle lives. it is the `backup-control` dataset inside the bundle, so any
//! device holding the dataset key can update the backup without a passkey ceremony.

use ed25519_dalek::SigningKey;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use super::bundle::b64;
use super::BackupRng;
use crate::identity::foundation::{KeyScheme, PeerKey};
use crate::identity::Ed25519Signer;
use crate::protocol::RelayProof;
use crate::relay::{put_proof_bytes, retract_proof_bytes};

pub const CONTROL_DATASET: &str = "backup-control";

/// the client's own floor between backups (plan 3.4): one hour.
const DEFAULT_INTERVAL_FLOOR_MS: u64 = 60 * 60 * 1000;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ControlRecord {
    pub v: u32,
    /// `W` is the ed25519 key from this seed.
    #[serde(with = "b64")]
    pub write_seed: [u8; 32],
    pub last_seq: u64,
    pub targets: Vec<BackupTarget>,
    pub enabled: bool,
    pub interval_floor_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_ok_at: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BackupTarget {
    pub slot_id: Uuid,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_id: Option<String>,
    pub kind: TargetKind,
    /// `locator:<hex>`, from `Unlock::locator`.
    pub locator: String,
    pub hubs: Vec<PeerKey>,
    /// assumption (CHAT): the contract leaves this shape open; it is opaque json owned by the
    /// relay card (BACKUP-1a3).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hub_slot_state: Option<Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TargetKind {
    Passkey,
    RecoveryCode,
}

impl ControlRecord {
    /// a new, enabled record with a fresh write seed (one draw) and no targets yet.
    pub fn new(rng: &mut BackupRng) -> Self {
        Self {
            v: 1,
            write_seed: rng.draw(),
            last_seq: 0,
            targets: Vec::new(),
            enabled: true,
            interval_floor_ms: DEFAULT_INTERVAL_FLOOR_MS,
            last_ok_at: None,
        }
    }

    /// `write_pub`, the public half of `W`, as an `ed25519-v1` peer key.
    pub fn write_pub(&self) -> PeerKey {
        PeerKey {
            scheme: KeyScheme::Ed25519V1,
            public_key: SigningKey::from_bytes(&self.write_seed)
                .verifying_key()
                .to_bytes()
                .to_vec(),
        }
    }

    /// the proof `W` signs for a put to `relay` (contract 4.6); `header_aad` is the put's
    /// `relay_header_aad`, and `bind` names `write_pub`, as the first put to a slot must.
    /// `None` when `seq` is past the safe integer range.
    pub fn put_proof(
        &self,
        relay: &PeerKey,
        header_aad: &[u8],
        payload: &[u8],
        seq: u64,
        bind: bool,
    ) -> Option<RelayProof> {
        let relay = relay.canonical_text().ok()?;
        let write_pub = bind
            .then(|| self.write_pub().canonical_text().ok())
            .flatten();
        let bytes = put_proof_bytes(&relay, header_aad, payload, seq, write_pub.as_deref())?;
        Some(RelayProof {
            write_pub,
            seq,
            sig: Ed25519Signer::from_seed(&self.write_seed).sign(&bytes),
        })
    }

    /// the proof `W` signs to retract its slot at `locator` (`locator:<hex>`) on `relay`.
    pub fn retract_proof(&self, relay: &PeerKey, locator: &str, seq: u64) -> Option<RelayProof> {
        let bytes = retract_proof_bytes(&relay.canonical_text().ok()?, locator, seq)?;
        Some(RelayProof {
            write_pub: None,
            seq,
            sig: Ed25519Signer::from_seed(&self.write_seed).sign(&bytes),
        })
    }

    /// the merge rule of contracts 4.5: the higher `last_seq` wins (ties keep `self`), and the
    /// targets are the union by `slot_id`, the winner's entry first.
    pub fn merge(self, other: Self) -> Self {
        let (mut winner, loser) = if other.last_seq > self.last_seq {
            (other, self)
        } else {
            (self, other)
        };
        for target in loser.targets {
            if !winner
                .targets
                .iter()
                .any(|kept| kept.slot_id == target.slot_id)
            {
                winner.targets.push(target);
            }
        }
        winner
    }
}

pub(super) fn valid(value: &Value) -> bool {
    serde_json::from_value::<ControlRecord>(value.clone()).is_ok_and(|record| record.v == 1)
}
