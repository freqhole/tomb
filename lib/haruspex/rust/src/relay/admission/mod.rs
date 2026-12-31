//! headless admission seal, with no registry, wire, store or transport dependency.
//! the port verifies authority-signed evidence against a trusted current selection, then
//! checks, seals or opens opaque bytes. opening does not authenticate the applicant.
//! remove this module and its relay declaration together.

use openmls_rust_crypto::RustCrypto;
use openmls_traits::{
    crypto::OpenMlsCrypto,
    types::{HpkeAeadType, HpkeCiphertext, HpkeConfig, HpkeKdfType, HpkeKemType, HpkeKeyPair},
};
use serde::Serialize;
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::{
    identity::{verify_signature, PeerKey, Signature},
    record::canonical_json,
};

const SUITE: &str = "x25519-hkdf-sha256-aes128gcm";
const HPKE: HpkeConfig = HpkeConfig(
    HpkeKemType::DhKem25519,
    HpkeKdfType::HkdfSha256,
    HpkeAeadType::AesGcm128,
);
const RECIPIENT_DOMAIN: &str = "haruspex/admission-recipient/v1";
const DELEGATION_DOMAIN: &str = "haruspex/admission-delegation/v1";
const SEAL_INFO: &[u8] = b"haruspex/admission-seal/v1";
const FRAME_TAG: [u8; 2] = [1, 1]; // headless framing only: version, suite
const CREATED_OFFSET: usize = FRAME_TAG.len() + 2 * 32;
const HEADER_BYTES: usize = CREATED_OFFSET + 2 * 8;
const KEM_BYTES: usize = 32;
const TAG_BYTES: usize = 16;
const MAX_SEALED_BYTES: usize = 16_384;
const MAX_LIFETIME_MS: u64 = 2_592_000_000;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

#[derive(Clone, PartialEq, Eq, Serialize)]
pub(crate) struct Scope {
    /// the same exact key names the authority, host, signer, sealing endpoint and pull target.
    pub(crate) endpoint: PeerKey,
    pub(crate) app: String,
}

#[derive(Clone, PartialEq, Eq, Serialize)]
pub(crate) struct Relay {
    pub(crate) app: String,
    pub(crate) key: PeerKey,
}

#[derive(Clone, Serialize)]
pub(crate) struct Recipient {
    pub(crate) scope: Scope,
    pub(crate) suite: String,
    pub(crate) public_key: [u8; KEM_BYTES],
    pub(crate) generation: u64,
    pub(crate) valid_until_ms: u64,
}

#[derive(Clone, Serialize)]
pub(crate) struct Delegation {
    pub(crate) scope: Scope,
    pub(crate) relay: Relay,
    pub(crate) valid_until_ms: u64,
}

/// supplied by the caller's current trusted state, never copied from an unverified offer.
/// matching only these selectors makes reselection, withdrawal and rotation fail closed.
pub(crate) struct Selection<'a> {
    pub(crate) scope: &'a Scope,
    pub(crate) recipient: [u8; 32],
    pub(crate) delegation: [u8; 32],
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Refusal {
    Binding,
    Time,
    Size,
    Frame,
    Crypto,
    /// a duplicate key, unknown field, unsupported version or out-of-bounds value.
    Schema,
    Signature,
    /// unshortened text that does not match the intent's commitment.
    Commitment,
    /// the carried device proof does not show the signing device active for the applicant.
    Proof,
}

impl Recipient {
    pub(crate) fn signing_bytes(&self) -> Result<Vec<u8>, Refusal> {
        if self.suite != SUITE
            || !(1..=MAX_SAFE_INTEGER).contains(&self.generation)
            || self.valid_until_ms > MAX_SAFE_INTEGER
        {
            return Err(Refusal::Binding);
        }
        signing_bytes(RECIPIENT_DOMAIN, self)
    }
}

impl Delegation {
    pub(crate) fn signing_bytes(&self) -> Result<Vec<u8>, Refusal> {
        if self.valid_until_ms > MAX_SAFE_INTEGER {
            return Err(Refusal::Binding);
        }
        signing_bytes(DELEGATION_DOMAIN, self)
    }
}

fn signing_bytes(domain: &str, statement: &impl Serialize) -> Result<Vec<u8>, Refusal> {
    let statement = serde_json::to_value(statement).map_err(|_| Refusal::Binding)?;
    canonical_json(&json!({ "domain": domain, "statement": statement }))
        .map(String::into_bytes)
        .map_err(|_| Refusal::Binding)
}

/// an operation-scoped view of verified evidence; verify anew against current state after
/// rotation, withdrawal or an async boundary. no previous selection is consulted.
pub(crate) struct VerifiedBinding<'a> {
    selection: &'a Selection<'a>,
    recipient: &'a Recipient,
    valid_until_ms: u64,
}

impl<'a> VerifiedBinding<'a> {
    pub(crate) fn verify(
        selection: &'a Selection<'a>,
        (recipient, recipient_signature): (&'a Recipient, &Signature),
        (delegation, delegation_signature): (&Delegation, &Signature),
        now_ms: u64,
    ) -> Result<Self, Refusal> {
        let valid_until_ms = recipient.valid_until_ms.min(delegation.valid_until_ms);
        if now_ms >= valid_until_ms {
            return Err(Refusal::Time);
        }
        for (scope, bytes, signature, selector) in [
            (
                &recipient.scope,
                recipient.signing_bytes()?,
                recipient_signature,
                selection.recipient,
            ),
            (
                &delegation.scope,
                delegation.signing_bytes()?,
                delegation_signature,
                selection.delegation,
            ),
        ] {
            if scope != selection.scope
                || <[u8; 32]>::from(Sha256::digest(&bytes)) != selector
                || !verify_signature(&selection.scope.endpoint, &bytes, signature)
            {
                return Err(Refusal::Binding);
            }
        }
        Ok(Self {
            selection,
            recipient,
            valid_until_ms,
        })
    }

    pub(crate) fn seal(
        &self,
        crypto: &RustCrypto,
        plaintext: &[u8],
        created_ms: u64,
        deadline_ms: u64,
        now_ms: u64,
    ) -> Result<Vec<u8>, Refusal> {
        if plaintext.len() > MAX_SEALED_BYTES - HEADER_BYTES - KEM_BYTES - TAG_BYTES {
            return Err(Refusal::Size);
        }
        let header = self.header(created_ms, deadline_ms, now_ms)?;
        let sealed = self.encode(crypto, plaintext, &header)?;
        self.check_held(&sealed, now_ms)?;
        Ok(sealed)
    }

    /// structural holding check only; HPKE integrity is checked by the authority at open.
    pub(crate) fn check_held(&self, sealed: &[u8], now_ms: u64) -> Result<(), Refusal> {
        if sealed.len() > MAX_SEALED_BYTES {
            return Err(Refusal::Size);
        }
        if sealed.len() < HEADER_BYTES + KEM_BYTES + TAG_BYTES {
            return Err(Refusal::Frame);
        }
        let (created, deadline) = sealed[CREATED_OFFSET..HEADER_BYTES].split_at(8);
        let header = self.header(
            u64::from_be_bytes(created.try_into().expect("fixed header width")),
            u64::from_be_bytes(deadline.try_into().expect("fixed header width")),
            now_ms,
        )?;
        if sealed[..HEADER_BYTES] != header {
            return Err(Refusal::Frame);
        }
        Ok(())
    }

    /// `keypair` comes from trusted host key storage, not from an offer or a held copy.
    pub(crate) fn open(
        &self,
        crypto: &RustCrypto,
        keypair: &HpkeKeyPair,
        sealed: &[u8],
        now_ms: u64,
    ) -> Result<Vec<u8>, Refusal> {
        self.check_held(sealed, now_ms)?;
        if keypair.public.as_slice() != self.recipient.public_key {
            return Err(Refusal::Binding);
        }
        let (header, payload) = sealed.split_at(HEADER_BYTES);
        let (kem, ciphertext) = payload.split_at(KEM_BYTES);
        crypto
            .hpke_open(
                HPKE,
                &HpkeCiphertext {
                    kem_output: kem.into(),
                    ciphertext: ciphertext.into(),
                },
                &keypair.private,
                SEAL_INFO,
                header,
            )
            .map_err(|_| Refusal::Crypto)
    }

    fn header(
        &self,
        created_ms: u64,
        deadline_ms: u64,
        now_ms: u64,
    ) -> Result<[u8; HEADER_BYTES], Refusal> {
        if created_ms > now_ms
            || now_ms >= deadline_ms.min(self.valid_until_ms)
            || deadline_ms - created_ms > MAX_LIFETIME_MS
        {
            return Err(Refusal::Time);
        }
        let mut header = [0; HEADER_BYTES];
        header[..2].copy_from_slice(&FRAME_TAG);
        header[2..34].copy_from_slice(&self.selection.recipient);
        header[34..CREATED_OFFSET].copy_from_slice(&self.selection.delegation);
        header[CREATED_OFFSET..CREATED_OFFSET + 8].copy_from_slice(&created_ms.to_be_bytes());
        header[CREATED_OFFSET + 8..].copy_from_slice(&deadline_ms.to_be_bytes());
        Ok(header)
    }

    fn encode(
        &self,
        crypto: &RustCrypto,
        plaintext: &[u8],
        header: &[u8; HEADER_BYTES],
    ) -> Result<Vec<u8>, Refusal> {
        let sealed = crypto
            .hpke_seal(
                HPKE,
                &self.recipient.public_key,
                SEAL_INFO,
                header,
                plaintext,
            )
            .map_err(|_| Refusal::Crypto)?;
        if sealed.kem_output.as_slice().len() != KEM_BYTES
            || sealed.ciphertext.as_slice().len() != plaintext.len() + TAG_BYTES
        {
            return Err(Refusal::Crypto);
        }
        Ok([
            header.as_slice(),
            sealed.kem_output.as_slice(),
            sealed.ciphertext.as_slice(),
        ]
        .concat())
    }
}

pub(crate) mod request;

#[cfg(test)]
mod tests;
