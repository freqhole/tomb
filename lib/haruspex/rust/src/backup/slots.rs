//! passkey and recovery-code slots (contracts 4.1 to 4.3): one derivation for both paths, the
//! recovery code's text form, and wrapping and unwrapping the dataset key.

use hkdf::Hkdf;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::bundle::{
    is_suite, open, seal, suite, suite_text, tuple, DatasetKey, KeySlot, AES_GCM, HKDF_SHA256,
};
use super::{BackupError, BackupRng, BundleInvalid};

/// the PRF label of generation 1; its sha-256 is the PRF input and every hkdf salt here.
pub const BACKUP_LABEL: &str = "haruspex/backup/v1";
const LOCATOR_INFO: &str = "haruspex/backup/locator/v1";
const PASSKEY_WRAP_INFO: &str = "haruspex/dataset-key/v1/passkey-wrap";
const RECOVERY_WRAP_INFO: &str = "haruspex/dataset-key/v1/recovery-wrap";
const RECOVERY_SEED_INFO: &str = "haruspex/backup/recovery-seed/v1";
const BACKUP_KEY_WRAP_INFO: &str = "haruspex/backup/backup-key-wrap/v1";
const SLOT_AAD: &str = "haruspex-key-slot";
const CROCKFORD: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_CHARS: usize = 52;
const CHECK_CHARS: usize = 4;

/// `SHA-256(BACKUP_LABEL)`: the passkey PRF input (`eval.first`) and the slots' salt.
pub fn prf_salt() -> [u8; 32] {
    Sha256::digest(BACKUP_LABEL.as_bytes()).into()
}

fn hkdf32(ikm: &[u8], info: &str) -> [u8; 32] {
    let mut out = [0u8; 32];
    Hkdf::<Sha256>::new(Some(&prf_salt()), ikm)
        .expand(info.as_bytes(), &mut out)
        .expect("32 bytes is a valid hkdf-sha256 length");
    out
}

/// a 256-bit recovery code. high entropy, so it is stretched only by one hkdf (contracts 4.2).
#[derive(Clone, PartialEq, Eq)]
pub struct RecoveryCode([u8; 32]);

impl RecoveryCode {
    pub fn generate(rng: &mut BackupRng) -> Self {
        Self(rng.draw())
    }

    pub fn from_bytes(bytes: [u8; 32]) -> Self {
        Self(bytes)
    }

    /// 52 crockford base32 characters of the code, then 4 of the first 20 bits of its
    /// sha-256, shown as 14 groups of 4 joined by `-`.
    pub fn text(&self) -> String {
        let chars = crockford(&self.0, CODE_CHARS) + &crockford(&self.check(), CHECK_CHARS);
        let groups: Vec<_> = chars
            .as_bytes()
            .chunks(4)
            .map(String::from_utf8_lossy)
            .collect();
        groups.join("-")
    }

    /// normalises (upper case, no `-` or spaces, `O` to `0`, `I` and `L` to `1`) and verifies
    /// the check group before any kdf runs.
    pub fn parse(text: &str) -> Result<Self, BackupError> {
        let values: Vec<u8> = text
            .chars()
            .filter(|ch| *ch != '-' && *ch != ' ')
            .map(|ch| match ch.to_ascii_uppercase() {
                'O' => Some(0),
                'I' | 'L' => Some(1),
                ch => CROCKFORD
                    .iter()
                    .position(|c| char::from(*c) == ch)
                    .map(|at| at as u8),
            })
            .collect::<Option<_>>()
            .ok_or(BackupError::RecoveryCodeInvalid)?;
        if values.len() != CODE_CHARS + CHECK_CHARS {
            return Err(BackupError::RecoveryCodeInvalid);
        }
        let bits = values[..CODE_CHARS]
            .iter()
            .flat_map(|value| (0..5).rev().map(move |bit| value >> bit & 1));
        let mut bytes = [0u8; 33];
        for (at, bit) in bits.enumerate() {
            bytes[at / 8] |= bit << (7 - at % 8);
        }
        let code = Self(bytes[..32].try_into().expect("32 bytes"));
        let check = crockford(&code.check(), CHECK_CHARS);
        let given: String = values[CODE_CHARS..]
            .iter()
            .map(|v| char::from(CROCKFORD[*v as usize]))
            .collect();
        if bytes[32] != 0 || check != given {
            return Err(BackupError::RecoveryCodeInvalid);
        }
        Ok(code)
    }

    fn check(&self) -> [u8; 3] {
        Sha256::digest(self.0)[..3].try_into().expect("3 bytes")
    }

    /// the recovery-code slot's wrap key: what live devices keep to seal new files.
    pub fn wrap_key(&self) -> [u8; 32] {
        Unlock::RecoveryCode(self.clone()).kek()
    }

    /// the key that seals the backup key's signer seed in a file; only the code derives it.
    pub fn backup_key_wrap_key(&self) -> [u8; 32] {
        hkdf32(&hkdf32(&self.0, RECOVERY_SEED_INFO), BACKUP_KEY_WRAP_INFO)
    }
}

impl Drop for RecoveryCode {
    fn drop(&mut self) {
        self.0.fill(0);
    }
}

impl std::fmt::Debug for RecoveryCode {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("RecoveryCode(..)")
    }
}

/// the first `chars * 5` bits of `bytes`, most significant first, zero padded at the end.
fn crockford(bytes: &[u8], chars: usize) -> String {
    let bit = |at: usize| bytes.get(at / 8).map_or(0, |byte| byte >> (7 - at % 8) & 1);
    (0..chars)
        .map(|index| {
            let value = (0..5).fold(0usize, |value, at| {
                value << 1 | usize::from(bit(index * 5 + at))
            });
            char::from(CROCKFORD[value])
        })
        .collect()
}

/// what opens a slot: a passkey's PRF output for `eval.first = prf_salt()`, or a recovery code.
#[derive(Clone)]
#[non_exhaustive]
pub enum Unlock {
    Passkey {
        credential_id: String,
        rp_id: String,
        prf_output: [u8; 32],
    },
    RecoveryCode(RecoveryCode),
}

impl std::fmt::Debug for Unlock {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Unlock::Passkey { credential_id, .. } => write!(formatter, "Passkey({credential_id})"),
            Unlock::RecoveryCode(_) => formatter.write_str("RecoveryCode(..)"),
        }
    }
}

impl Unlock {
    pub fn passkey(credential_id: &str, rp_id: &str, prf_output: [u8; 32]) -> Self {
        Unlock::Passkey {
            credential_id: credential_id.to_string(),
            rp_id: rp_id.to_string(),
            prf_output,
        }
    }

    /// the relay target of this credential's bundle: `locator:<hex>`.
    pub fn locator(&self) -> String {
        format!(
            "locator:{}",
            hex::encode(hkdf32(&self.seed(), LOCATOR_INFO))
        )
    }

    fn seed(&self) -> [u8; 32] {
        match self {
            Unlock::Passkey { prf_output, .. } => *prf_output,
            Unlock::RecoveryCode(code) => hkdf32(&code.0, RECOVERY_SEED_INFO),
        }
    }

    fn kek(&self) -> [u8; 32] {
        let info = match self {
            Unlock::Passkey { .. } => PASSKEY_WRAP_INFO,
            Unlock::RecoveryCode(_) => RECOVERY_WRAP_INFO,
        };
        hkdf32(&self.seed(), info)
    }
}

fn slot_aad(slot_id: Uuid, kind: &str, generation: u64) -> Vec<u8> {
    tuple(&[
        SLOT_AAD,
        &slot_id.to_string(),
        kind,
        &generation.to_string(),
        &suite_text(&suite(AES_GCM)),
    ])
}

fn unlock_kind(unlock: &Unlock) -> &'static str {
    match unlock {
        Unlock::Passkey { .. } => "passkey",
        Unlock::RecoveryCode(_) => "recovery_code",
    }
}

fn wrap(
    kek: &[u8; 32],
    kind: &str,
    generation: u64,
    key: &DatasetKey,
    rng: &mut BackupRng,
) -> (Uuid, [u8; 12], Vec<u8>) {
    let slot_id = uuid::Builder::from_random_bytes(rng.draw()).into_uuid();
    let nonce = rng.draw();
    let wrapped_key = seal(
        kek,
        &nonce,
        key.as_bytes(),
        &slot_aad(slot_id, kind, generation),
    );
    (slot_id, nonce, wrapped_key)
}

/// a recovery-code slot wrapping `key` under a stored `wrap_key` (`RecoveryCode::wrap_key`), so
/// a device that never holds the code can seal. draws the slot id then the nonce, as `add_slot`.
pub fn add_recovery_slot(
    wrap_key: &[u8; 32],
    generation: u64,
    key: &DatasetKey,
    rng: &mut BackupRng,
) -> KeySlot {
    let (slot_id, nonce, wrapped_key) = wrap(wrap_key, "recovery_code", generation, key, rng);
    KeySlot::RecoveryCode {
        slot_id,
        generation,
        kdf_suite: suite(HKDF_SHA256),
        wrap_suite: suite(AES_GCM),
        salt: prf_salt(),
        nonce,
        wrapped_key,
    }
}

/// wraps `key` for `unlock`. draws the slot id (16 bytes, as a v4 uuid) then the nonce.
pub fn add_slot(
    unlock: &Unlock,
    generation: u64,
    key: &DatasetKey,
    rng: &mut BackupRng,
) -> KeySlot {
    let (slot_id, nonce, wrapped_key) =
        wrap(&unlock.kek(), unlock_kind(unlock), generation, key, rng);
    match unlock {
        Unlock::Passkey {
            credential_id,
            rp_id,
            ..
        } => KeySlot::Passkey {
            slot_id,
            generation,
            credential_id: credential_id.clone(),
            rp_id: rp_id.clone(),
            prf_suite: suite(HKDF_SHA256),
            wrap_suite: suite(AES_GCM),
            prf_salt: prf_salt(),
            nonce,
            wrapped_key,
        },
        Unlock::RecoveryCode(_) => KeySlot::RecoveryCode {
            slot_id,
            generation,
            kdf_suite: suite(HKDF_SHA256),
            wrap_suite: suite(AES_GCM),
            salt: prf_salt(),
            nonce,
            wrapped_key,
        },
    }
}

/// unwraps the dataset key from the first slot of `slots` that `unlock` opens.
pub(crate) fn open_slot(slots: &[KeySlot], unlock: &Unlock) -> Result<DatasetKey, BundleInvalid> {
    let kek = unlock.kek();
    let mut failure = BundleInvalid::NoSlot;
    for slot in slots {
        let (kind, slot_id, generation, kdf_suite, wrap_suite, salt, nonce, wrapped_key) =
            match (slot, unlock) {
                (
                    KeySlot::Passkey {
                        slot_id,
                        generation,
                        credential_id,
                        rp_id,
                        prf_suite,
                        wrap_suite,
                        prf_salt,
                        nonce,
                        wrapped_key,
                    },
                    Unlock::Passkey {
                        credential_id: wanted,
                        rp_id: wanted_rp,
                        ..
                    },
                ) if credential_id == wanted && rp_id == wanted_rp => (
                    "passkey",
                    slot_id,
                    generation,
                    prf_suite,
                    wrap_suite,
                    prf_salt,
                    nonce,
                    wrapped_key,
                ),
                (
                    KeySlot::RecoveryCode {
                        slot_id,
                        generation,
                        kdf_suite,
                        wrap_suite,
                        salt,
                        nonce,
                        wrapped_key,
                    },
                    Unlock::RecoveryCode(_),
                ) => (
                    "recovery_code",
                    slot_id,
                    generation,
                    kdf_suite,
                    wrap_suite,
                    salt,
                    nonce,
                    wrapped_key,
                ),
                _ => continue,
            };
        if !is_suite(kdf_suite, HKDF_SHA256) || !is_suite(wrap_suite, AES_GCM) {
            failure = BundleInvalid::UnknownSuite;
            continue;
        }
        if *salt != prf_salt() {
            failure = BundleInvalid::Malformed;
            continue;
        }
        let aad = slot_aad(*slot_id, kind, *generation);
        match open(&kek, nonce, wrapped_key, &aad, BundleInvalid::WrongKey) {
            Ok(key) => {
                return <[u8; 32]>::try_from(key)
                    .map(DatasetKey::from_bytes)
                    .map_err(|_| BundleInvalid::Malformed)
            }
            Err(reason) => failure = reason,
        }
    }
    Err(failure)
}
