//! arming a backup key and the recovery string. arming draws, in this order (the shared fixtures
//! depend on it): the recovery code 32, the backup key's signer seed 32, the wrap nonce 12. the
//! seed is sealed once into `backup_key.wrapped` under a key only the code derives; live devices
//! keep the maintenance material, which seals new files and finds copies but cannot sign or open
//! `wrapped`. the code is shown once as the recovery string and never stored.

use serde::{Deserialize, Serialize};

use super::bundle::{open, seal, suite, tuple, AES_GCM};
use super::{BackupError, BackupRng, BundleInvalid, RecoveryCode, Unlock};
use crate::identity::foundation::{KeyScheme, SuiteRef};
use crate::identity::signing::{base64url_decode, base64url_encode};
use crate::identity::{Ed25519Signer, PeerKey};

const RECOVERY_PREFIX: &str = "haruspex-recovery:";
const RECOVERY_V: &str = "1";
const MAX_HUBS: usize = 8;
const MAX_RECOVERY_BYTES: usize = 1024;
const BACKUP_KEY_AAD: &str = "haruspex-backup-key";

/// the payload's `backup_key.wrapped`: the backup key's signer seed, sealed under
/// `RecoveryCode::backup_key_wrap_key`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WrappedSeed {
    pub suite: SuiteRef,
    pub nonce: String,
    pub ciphertext: String,
}

/// the payload's `backup_key`: the public key armed in device history and its sealed seed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SealedBackupKey {
    pub key: PeerKey,
    pub wrapped: WrappedSeed,
}

/// what live devices keep after arming; shared only over private sibling sync.
#[derive(Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct BackupMaintenance {
    pub backup_key: SealedBackupKey,
    /// the recovery slot's wrap key: `seal_file` takes it in place of the code.
    pub wrap_key: [u8; 32],
    /// `locator:<hex>`, where relay hubs keep copies.
    pub locator: String,
    /// the relay hubs printed in the recovery string, distinct and sorted.
    pub hubs: Vec<PeerKey>,
}

impl std::fmt::Debug for BackupMaintenance {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("BackupMaintenance")
            .field("backup_key", &self.backup_key.key)
            .field("locator", &self.locator)
            .finish_non_exhaustive()
    }
}

/// a freshly armed backup key. `seed` signs only the backup key's acceptance of the arm.
#[non_exhaustive]
pub struct ArmedBackupKey {
    /// shown once through `recovery_string`, never stored.
    pub code: RecoveryCode,
    pub seed: [u8; 32],
    pub maintenance: BackupMaintenance,
}

impl Drop for ArmedBackupKey {
    fn drop(&mut self) {
        self.seed.fill(0);
    }
}

fn hub_list(hubs: &[PeerKey]) -> Result<Vec<PeerKey>, BackupError> {
    let mut list: Vec<(String, PeerKey)> = hubs
        .iter()
        .map(|hub| {
            hub.canonical_text()
                .map(|text| (text, hub.clone()))
                .map_err(|_| BackupError::RecoveryCodeInvalid)
        })
        .collect::<Result<_, _>>()?;
    list.sort_by(|a, b| a.0.cmp(&b.0));
    list.dedup_by(|a, b| a.0 == b.0);
    if list.len() > MAX_HUBS {
        return Err(BackupError::RecoveryCodeInvalid);
    }
    Ok(list.into_iter().map(|(_, hub)| hub).collect())
}

fn seed_aad(identity: &PeerKey, key: &PeerKey) -> Result<Vec<u8>, BackupError> {
    let identity = identity
        .canonical_text()
        .map_err(|_| BackupError::RecoveryCodeInvalid)?;
    let key = key
        .canonical_text()
        .map_err(|_| BackupError::RecoveryCodeInvalid)?;
    Ok(tuple(&[BACKUP_KEY_AAD, &identity, &key]))
}

/// arms a new backup key for `identity`, printing `hubs` in its recovery string.
pub fn arm_backup_key(
    identity: &PeerKey,
    hubs: &[PeerKey],
    rng: &mut BackupRng,
) -> Result<ArmedBackupKey, BackupError> {
    let hubs = hub_list(hubs)?;
    let code = RecoveryCode::generate(rng);
    let seed: [u8; 32] = rng.draw();
    let nonce: [u8; 12] = rng.draw();
    let key = Ed25519Signer::from_seed(&seed).key().clone();
    let mut wrapping = code.backup_key_wrap_key();
    let ciphertext = seal(&wrapping, &nonce, &seed, &seed_aad(identity, &key)?);
    wrapping.fill(0);
    let maintenance = BackupMaintenance {
        backup_key: SealedBackupKey {
            key,
            wrapped: WrappedSeed {
                suite: suite(AES_GCM),
                nonce: base64url_encode(&nonce),
                ciphertext: base64url_encode(&ciphertext),
            },
        },
        wrap_key: code.wrap_key(),
        locator: Unlock::RecoveryCode(code.clone()).locator(),
        hubs,
    };
    Ok(ArmedBackupKey {
        code,
        seed,
        maintenance,
    })
}

/// the backup key's signer seed from a file's `backup_key`, if `code` opens it and it signs as
/// `backup_key.key`.
pub fn unwrap_backup_seed(
    code: &RecoveryCode,
    identity: &PeerKey,
    backup_key: &SealedBackupKey,
) -> Result<[u8; 32], BackupError> {
    let wrapped = &backup_key.wrapped;
    if !super::bundle::is_suite(&wrapped.suite, AES_GCM) {
        return Err(BundleInvalid::UnknownSuite.into());
    }
    let nonce: [u8; 12] = base64url_decode(&wrapped.nonce)
        .and_then(|nonce| nonce.try_into().ok())
        .ok_or(BundleInvalid::Malformed)?;
    let ciphertext = base64url_decode(&wrapped.ciphertext).ok_or(BundleInvalid::Malformed)?;
    let mut wrapping = code.backup_key_wrap_key();
    let opened = open(
        &wrapping,
        &nonce,
        &ciphertext,
        &seed_aad(identity, &backup_key.key)?,
        BundleInvalid::WrongKey,
    );
    wrapping.fill(0);
    let mut plain = opened?;
    let seed = <[u8; 32]>::try_from(plain.as_slice()).map_err(|_| BundleInvalid::Malformed);
    plain.fill(0);
    let seed = seed?;
    if Ed25519Signer::from_seed(&seed).key() != &backup_key.key {
        return Err(BundleInvalid::Malformed.into());
    }
    Ok(seed)
}

/// `haruspex-recovery:1:<code>[@<hub>[,<hub>]...]`, the same text for the screen and the QR code.
pub fn recovery_string(code: &RecoveryCode, hubs: &[PeerKey]) -> Result<String, BackupError> {
    let list = hub_list(hubs)?;
    let mut text = format!("{RECOVERY_PREFIX}{RECOVERY_V}:{}", code.text());
    if !list.is_empty() {
        let hubs: Vec<String> = list
            .iter()
            .map(|hub| hub.canonical_text().expect("checked by hub_list"))
            .collect();
        text = format!("{text}@{}", hubs.join(","));
    }
    if text.len() > MAX_RECOVERY_BYTES {
        return Err(BackupError::RecoveryCodeInvalid);
    }
    Ok(text)
}

/// the code and the hubs to ask, from a recovery string or a bare code. the length is checked
/// before anything else; a newer version refuses with `recovery_code_unsupported`; a hub of a key
/// scheme this build does not know is skipped; any other malformed part refuses the whole string.
pub fn parse_recovery_string(input: &str) -> Result<(RecoveryCode, Vec<PeerKey>), BackupError> {
    let invalid = BackupError::RecoveryCodeInvalid;
    if input.len() > MAX_RECOVERY_BYTES {
        return Err(invalid);
    }
    let text = input.trim();
    let Some(after) = text.strip_prefix(RECOVERY_PREFIX) else {
        return Ok((RecoveryCode::parse(text)?, Vec::new()));
    };
    let (version, rest) = match after.split_once(':') {
        Some((version, rest)) => (version, Some(rest)),
        None => (after, None),
    };
    if version != RECOVERY_V {
        let numeric = version.starts_with(|ch: char| ('1'..='9').contains(&ch))
            && version.chars().all(|ch| ch.is_ascii_digit());
        return Err(if numeric && rest.is_some() {
            BackupError::RecoveryCodeUnsupported
        } else {
            invalid
        });
    }
    let mut parts = rest.unwrap_or_default().split('@');
    let code = RecoveryCode::parse(parts.next().unwrap_or_default())?;
    let hub_text = parts.next();
    if parts.next().is_some() {
        return Err(invalid);
    }
    let Some(hub_text) = hub_text else {
        return Ok((code, Vec::new()));
    };
    let listed: Vec<&str> = hub_text.split(',').collect();
    if listed.len() > MAX_HUBS || listed.windows(2).any(|pair| pair[1] <= pair[0]) {
        return Err(invalid);
    }
    let mut hubs = Vec::new();
    for hub in listed {
        let parsed = PeerKey::parse(hub).map_err(|_| BackupError::RecoveryCodeInvalid)?;
        if parsed.canonical_text().ok().as_deref() != Some(hub) {
            return Err(BackupError::RecoveryCodeInvalid);
        }
        if !matches!(parsed.scheme, KeyScheme::Unknown { .. }) {
            hubs.push(parsed);
        }
    }
    Ok((code, hubs))
}
