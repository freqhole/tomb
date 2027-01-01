//! the write key `W` of a backup copy (contract 4.6): an ed25519 key from a 32-byte seed that
//! signs the relay proofs for putting and retracting the copy's slot.

use std::fmt;

use ed25519_dalek::SigningKey;

use crate::identity::foundation::{KeyScheme, PeerKey};
use crate::identity::Ed25519Signer;
use crate::protocol::RelayProof;
use crate::relay::{put_proof_bytes, retract_proof_bytes};

pub struct WriteKey([u8; 32]);

impl fmt::Debug for WriteKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("WriteKey(<redacted>)")
    }
}

impl WriteKey {
    pub fn from_seed(seed: [u8; 32]) -> Self {
        Self(seed)
    }

    /// `write_pub`, the public half of `W`, as an `ed25519-v1` peer key.
    fn write_pub(&self) -> PeerKey {
        PeerKey {
            scheme: KeyScheme::Ed25519V1,
            public_key: SigningKey::from_bytes(&self.0)
                .verifying_key()
                .to_bytes()
                .to_vec(),
        }
    }

    /// the proof `W` signs for a put to `relay`; `header_aad` is the put's `relay_header_aad`,
    /// and `bind` names `write_pub`, as the first put to a slot must. `None` when `seq` is past
    /// the safe integer range.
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
            sig: Ed25519Signer::from_seed(&self.0).sign(&bytes),
        })
    }

    /// the proof `W` signs to retract its slot at `locator` (`locator:<hex>`) on `relay`.
    pub fn retract_proof(&self, relay: &PeerKey, locator: &str, seq: u64) -> Option<RelayProof> {
        let bytes = retract_proof_bytes(&relay.canonical_text().ok()?, locator, seq)?;
        Some(RelayProof {
            write_pub: None,
            seq,
            sig: Ed25519Signer::from_seed(&self.0).sign(&bytes),
        })
    }
}
