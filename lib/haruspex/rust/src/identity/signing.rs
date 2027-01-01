//! signatures over haruspex statements. a signature names its suite, so a new algorithm is a new
//! table entry; verification fails closed on any suite, key or value it does not understand.

use ed25519_dalek::{Signer as _, SigningKey, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::foundation::{KeyScheme, PeerKey};

pub const ED25519_V1: &str = "ed25519-v1";
pub const MAX_SUITE_BYTES: usize = 32;
pub const MAX_SIGNATURE_VALUE_BYTES: usize = 16 * 1024;

/// a suite name and its signature bytes as base64url without padding; bounds hold on decode.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "SignatureFields")]
pub struct Signature {
    pub suite: String,
    pub value: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SignatureFields {
    suite: String,
    value: String,
}

impl TryFrom<SignatureFields> for Signature {
    type Error = &'static str;

    fn try_from(fields: SignatureFields) -> Result<Self, Self::Error> {
        let signature = Signature {
            suite: fields.suite,
            value: fields.value,
        };
        if signature.within_bounds() {
            Ok(signature)
        } else {
            Err("signature suite or value is out of bounds")
        }
    }
}

impl Signature {
    fn within_bounds(&self) -> bool {
        (1..=MAX_SUITE_BYTES).contains(&self.suite.len())
            && self.value.len() <= MAX_SIGNATURE_VALUE_BYTES
    }

    /// an opaque id for the evidence: sha256 over the canonical json of the signature.
    pub fn evidence_id(&self) -> String {
        let text = crate::record::canonical_json(&serde_json::json!({
            "suite": self.suite,
            "value": self.value,
        }))
        .expect("two strings always serialize");
        format!("sha256:{}", hex::encode(Sha256::digest(text.as_bytes())))
    }
}

/// signs as one ed25519-v1 key held as its 32-byte seed.
pub struct Ed25519Signer {
    signing: SigningKey,
    key: PeerKey,
}

impl Ed25519Signer {
    pub fn from_seed(seed: &[u8; 32]) -> Self {
        let signing = SigningKey::from_bytes(seed);
        let key = PeerKey {
            scheme: KeyScheme::Ed25519V1,
            public_key: signing.verifying_key().to_bytes().to_vec(),
        };
        Self { signing, key }
    }

    pub fn key(&self) -> &PeerKey {
        &self.key
    }

    pub fn sign(&self, message: &[u8]) -> Signature {
        Signature {
            suite: ED25519_V1.to_owned(),
            value: base64url_encode(&self.signing.sign(message).to_bytes()),
        }
    }
}

type SuiteVerify = fn(&PeerKey, &[u8], &[u8]) -> bool;

const SUITES: &[(&str, SuiteVerify)] = &[(ED25519_V1, verify_ed25519_v1)];

/// true only when a known suite accepts the signature for this key and message.
pub fn verify_signature(key: &PeerKey, message: &[u8], signature: &Signature) -> bool {
    if !signature.within_bounds() {
        return false;
    }
    let Some((_, verify)) = SUITES.iter().find(|(name, _)| *name == signature.suite) else {
        return false;
    };
    base64url_decode(&signature.value).is_some_and(|bytes| verify(key, message, &bytes))
}

fn verify_ed25519_v1(key: &PeerKey, message: &[u8], signature: &[u8]) -> bool {
    if key.scheme != KeyScheme::Ed25519V1 {
        return false;
    }
    let (Ok(public), Ok(signature)) = (
        <[u8; 32]>::try_from(key.public_key.as_slice()),
        ed25519_dalek::Signature::from_slice(signature),
    ) else {
        return false;
    };
    VerifyingKey::from_bytes(&public)
        .is_ok_and(|verifying| verifying.verify_strict(message, &signature).is_ok())
}

const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

pub(crate) fn base64url_encode(bytes: &[u8]) -> String {
    let mut text = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let word = chunk.iter().enumerate().fold(0u32, |word, (index, byte)| {
            word | u32::from(*byte) << (16 - 8 * index)
        });
        for index in 0..=chunk.len() {
            text.push(char::from(
                ALPHABET[(word >> (18 - 6 * index) & 63) as usize],
            ));
        }
    }
    text
}

/// strict: the url-safe alphabet only, no padding, and unused trailing bits must be zero.
pub(crate) fn base64url_decode(text: &str) -> Option<Vec<u8>> {
    if text.len() % 4 == 1 {
        return None;
    }
    let mut bytes = Vec::with_capacity(text.len() * 3 / 4);
    for chunk in text.as_bytes().chunks(4) {
        let mut word = 0u32;
        for (index, symbol) in chunk.iter().enumerate() {
            let value = ALPHABET.iter().position(|candidate| candidate == symbol)?;
            word |= (value as u32) << (18 - 6 * index);
        }
        let count = chunk.len() - 1;
        let unused = word & (0xff_ffff >> (8 * count));
        if count < 3 && unused != 0 {
            return None;
        }
        bytes.extend((0..count).map(|index| (word >> (16 - 8 * index)) as u8));
    }
    Some(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64url_round_trips_and_rejects_loose_text() {
        for length in 0..8 {
            let bytes: Vec<u8> = (0..length).map(|index| 250 - index as u8).collect();
            let text = base64url_encode(&bytes);
            assert_eq!(base64url_decode(&text).as_deref(), Some(bytes.as_slice()));
        }
        assert_eq!(base64url_encode(b"\xfb\xff"), "-_8");
        for loose in ["A", "AB==", "+/8", "AB", "-_9", "A B"] {
            assert_eq!(base64url_decode(loose), None, "{loose}");
        }
    }

    #[test]
    fn decoding_enforces_the_wire_bounds() {
        let decode = |suite: &str, value: &str| {
            serde_json::from_value::<Signature>(
                serde_json::json!({ "suite": suite, "value": value }),
            )
        };
        assert!(decode("ml-dsa-65-v1", "AA").is_ok());
        assert!(decode("", "AA").is_err());
        assert!(decode(&"s".repeat(33), "AA").is_err());
        assert!(decode(ED25519_V1, &"A".repeat(MAX_SIGNATURE_VALUE_BYTES)).is_ok());
        assert!(decode(ED25519_V1, &"A".repeat(MAX_SIGNATURE_VALUE_BYTES + 1)).is_err());
    }
}
