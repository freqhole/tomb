//! the encrypted identity backup: the `.haruspex-backup` file (`seal_file` / `open_file`, one
//! recovery-code slot), the recovery code and its string (`recovery_string` /
//! `parse_recovery_string`, `arm_backup_key`, `unwrap_backup_seed`, `BackupMaintenance`), the
//! copy write key (`WriteKey`) that signs hub put and retract proofs, `BackupRng` and the typed
//! `BackupError`. everything here is pure: time, ids and randomness come in as parameters
//! (`BackupRng::Seeded` in tests).
//!
//! never depends on: stores, the relay, the peer core, the clock or io. the hub copies and the
//! restore flow live with their callers.
//!
//! removal: delete this directory, the `backup` feature and its two crates in `Cargo.toml`, and
//! the `pub mod backup;` line in `lib.rs`.

mod bundle;
mod file;
mod recovery;
mod slots;
mod write_key;

#[cfg(test)]
mod tests;

pub use file::{open_file, seal_file, BackupScope};
pub use recovery::{
    arm_backup_key, parse_recovery_string, recovery_string, unwrap_backup_seed, ArmedBackupKey,
    BackupMaintenance, SealedBackupKey, WrappedSeed,
};
pub use slots::RecoveryCode;
pub use write_key::WriteKey;

/// a typed backup failure; `code()` is the stable snake_case reason.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[non_exhaustive]
pub enum BackupError {
    /// the recovery code text does not parse or its check group is wrong (before any kdf).
    #[error("recovery code invalid")]
    RecoveryCodeInvalid,
    /// a recovery string of a newer version than this build reads.
    #[error("recovery code unsupported")]
    RecoveryCodeUnsupported,
    /// the file cannot be opened; nothing is imported.
    #[error("bundle invalid: {}", .0.code())]
    BundleInvalid(BundleInvalid),
    /// the file or its plaintext is over its scope's cap.
    #[error("bundle too large: {bytes} bytes, cap {cap}")]
    TooLarge { bytes: usize, cap: usize },
}

impl BackupError {
    pub fn code(&self) -> &'static str {
        match self {
            BackupError::RecoveryCodeInvalid => "recovery_code_invalid",
            BackupError::RecoveryCodeUnsupported => "recovery_code_unsupported",
            BackupError::BundleInvalid(_) => "bundle_invalid",
            BackupError::TooLarge { .. } => "bundle_too_large",
        }
    }
}

/// why a file failed to open.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum BundleInvalid {
    /// not json, a missing field, bad base64url, a wrong length or a wrong slot salt.
    Malformed,
    UnsupportedVersion,
    UnknownSuite,
    /// the slot did not unwrap: a wrong code or a changed slot.
    WrongKey,
    /// the payload failed authentication.
    Tampered,
    /// the payload decrypted but is not canonical json within the depth cap.
    DatasetInvalid,
}

impl BundleInvalid {
    pub fn code(&self) -> &'static str {
        match self {
            BundleInvalid::Malformed => "malformed",
            BundleInvalid::UnsupportedVersion => "unsupported_version",
            BundleInvalid::UnknownSuite => "unknown_suite",
            BundleInvalid::WrongKey => "wrong_key",
            BundleInvalid::Tampered => "tampered",
            BundleInvalid::DatasetInvalid => "dataset_invalid",
        }
    }
}

impl From<BundleInvalid> for BackupError {
    fn from(reason: BundleInvalid) -> Self {
        BackupError::BundleInvalid(reason)
    }
}

/// where the backup's randomness comes from. `Seeded` draw `i` is
/// `blake3::keyed_hash(seed, u64_be(i))` cut to the length asked for (at most 32 bytes), the
/// same construction as `SealRng::Seeded`, so the ts twin reproduces the fixtures.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BackupRng {
    Os,
    Seeded { seed: [u8; 32], counter: u64 },
}

impl BackupRng {
    pub fn seeded(seed: [u8; 32]) -> Self {
        BackupRng::Seeded { seed, counter: 0 }
    }

    pub(crate) fn draw<const N: usize>(&mut self) -> [u8; N] {
        let mut out = [0u8; N];
        match self {
            BackupRng::Os => rand::fill(&mut out),
            BackupRng::Seeded { seed, counter } => {
                let hash = blake3::keyed_hash(seed, &counter.to_be_bytes());
                out.copy_from_slice(&hash.as_bytes()[..N]);
                *counter += 1;
            }
        }
        out
    }
}
