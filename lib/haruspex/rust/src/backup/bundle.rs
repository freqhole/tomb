//! the file's key slot and dataset key, plus the aes-256-gcm-v1 seal and open helpers and the
//! canonical additional-data tuple they use.

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::Aes256Gcm;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::BundleInvalid;
use crate::identity::foundation::SuiteRef;

pub(crate) const AES_GCM: &str = "aes-256-gcm-v1";
pub(crate) const HKDF_SHA256: &str = "hkdf-sha256-v1";

pub(crate) fn suite(id: &str) -> SuiteRef {
    SuiteRef {
        id: id.to_string(),
        version: 1,
    }
}

pub(crate) fn is_suite(suite: &SuiteRef, id: &str) -> bool {
    suite.id == id && suite.version == 1
}

/// the file's one slot shape: the dataset key wrapped under the recovery code's wrap key. the
/// `kind` tag stays on the wire.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum KeySlot {
    RecoveryCode {
        slot_id: Uuid,
        generation: u64,
        kdf_suite: SuiteRef,
        wrap_suite: SuiteRef,
        #[serde(with = "b64")]
        salt: [u8; 32],
        #[serde(with = "b64")]
        nonce: [u8; 12],
        #[serde(with = "b64")]
        wrapped_key: Vec<u8>,
    },
}

/// the fresh 32-byte key that encrypts one file's payload.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct DatasetKey([u8; 32]);

impl DatasetKey {
    pub(crate) fn generate(rng: &mut super::BackupRng) -> Self {
        Self(rng.draw())
    }

    pub(crate) fn from_bytes(bytes: [u8; 32]) -> Self {
        Self(bytes)
    }

    pub(crate) fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }
}

impl std::fmt::Debug for DatasetKey {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("DatasetKey(..)")
    }
}

/// assumption: the foundation names a "canonical length-prefixed tuple" without bytes;
/// each element is its utf-8 text (integers in decimal, uuids lowercase hyphenated, a suite as
/// its canonical json) preceded by its byte length as a big-endian u32.
pub(crate) fn tuple(parts: &[&str]) -> Vec<u8> {
    parts.iter().fold(Vec::new(), |mut out, part| {
        out.extend_from_slice(&(part.len() as u32).to_be_bytes());
        out.extend_from_slice(part.as_bytes());
        out
    })
}

pub(crate) fn suite_text(suite: &SuiteRef) -> String {
    crate::record::canonical_json(&serde_json::json!(suite)).expect("a suite is plain json")
}

pub(crate) fn seal(key: &[u8; 32], nonce: &[u8; 12], plaintext: &[u8], aad: &[u8]) -> Vec<u8> {
    Aes256Gcm::new(key.into())
        .encrypt(
            nonce.into(),
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .expect("aes-gcm seals any input under the bundle caps")
}

pub(crate) fn open(
    key: &[u8; 32],
    nonce: &[u8; 12],
    ciphertext: &[u8],
    aad: &[u8],
    reason: BundleInvalid,
) -> Result<Vec<u8>, BundleInvalid> {
    Aes256Gcm::new(key.into())
        .decrypt(
            nonce.into(),
            Payload {
                msg: ciphertext,
                aad,
            },
        )
        .map_err(|_| reason)
}

/// base64url without padding for `Vec<u8>` and fixed arrays (strict: a wrong length fails).
pub(crate) mod b64 {
    use serde::{de::Error, Deserialize, Deserializer, Serializer};

    use crate::identity::signing::{base64url_decode, base64url_encode};

    pub fn serialize<S: Serializer, T: AsRef<[u8]>>(
        bytes: &T,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&base64url_encode(bytes.as_ref()))
    }

    pub fn deserialize<'de, D: Deserializer<'de>, T: TryFrom<Vec<u8>>>(
        deserializer: D,
    ) -> Result<T, D::Error> {
        let text = String::deserialize(deserializer)?;
        base64url_decode(&text)
            .and_then(|bytes| T::try_from(bytes).ok())
            .ok_or_else(|| D::Error::custom("bad base64url or length"))
    }
}
