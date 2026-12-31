//! the encrypted identity backup: the foundation's `EncryptedBundle` with passkey and
//! recovery-code slots, the dataset registry, the backup control record, and the pure `build`
//! (datasets in, bundle bytes out) and `import` (bundle bytes in, datasets out).
//!
//! port: `build`, `import`, `add_slot`, `Unlock`, `RecoveryCode`, `DatasetRegistry`,
//! `SizePolicy`, `ControlRecord`, `BackupRng`, the typed `BackupError`, the
//! `.haruspex-backup` file's `seal_file` / `open_file`, and the recovery layer
//! (`recovery_string` / `parse_recovery_string`, `arm_backup_key`, `unwrap_backup_seed`,
//! `BackupMaintenance`). everything here is
//! pure: time, ids and randomness come in as parameters (`BackupRng::Seeded` in tests).
//!
//! never depends on: stores, the relay, the peer core, the clock or io. the relay put and the
//! restore flow live with their callers.
//!
//! removal: delete this directory, the `backup` feature and its two crates in `Cargo.toml`, and
//! the `pub mod backup;` line in `lib.rs`.

mod build;
mod bundle;
mod control;
mod datasets;
mod file;
mod import;
mod recovery;
mod slots;

#[cfg(test)]
mod tests;

pub use build::{build, BuildInput};
pub use bundle::{DatasetKey, EncryptedBundle, EncryptedRecord, KeySlot, BUNDLE_V};
pub use control::{BackupTarget, ControlRecord, TargetKind, CONTROL_DATASET};
pub use datasets::{DatasetRegistry, DatasetRegistryError, DatasetSpec, Datasets, SizePolicy};
pub use file::{
    json_depth, open_file, seal_file, BackupScope, FILE_FORMAT, FILE_MAX_DEPTH, FILE_V,
};
pub use import::{import, Imported};
pub use recovery::{
    arm_backup_key, parse_recovery_string, recovery_string, unwrap_backup_seed, ArmedBackupKey,
    BackupMaintenance, SealedBackupKey, WrappedSeed,
};
pub use slots::{add_recovery_slot, add_slot, prf_salt, RecoveryCode, Unlock, BACKUP_LABEL};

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
    /// the bundle cannot be opened; nothing is imported.
    #[error("bundle invalid: {}", .0.code())]
    BundleInvalid(BundleInvalid),
    /// a dataset (`Some`) or the whole serialized bundle (`None`) is over its cap.
    #[error("bundle too large: {bytes} bytes, cap {cap}")]
    TooLarge {
        dataset: Option<String>,
        bytes: usize,
        cap: usize,
    },
    /// `build` was given a dataset nobody registered.
    #[error("dataset not registered: {0}")]
    UnknownDataset(String),
}

impl BackupError {
    pub fn code(&self) -> &'static str {
        match self {
            BackupError::RecoveryCodeInvalid => "recovery_code_invalid",
            BackupError::RecoveryCodeUnsupported => "recovery_code_unsupported",
            BackupError::BundleInvalid(_) => "bundle_invalid",
            BackupError::TooLarge { .. } => "bundle_too_large",
            BackupError::UnknownDataset(_) => "unknown_dataset",
        }
    }
}

/// why a bundle failed to open.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum BundleInvalid {
    /// not json, a missing field, bad base64url, a wrong length or a wrong slot salt.
    Malformed,
    UnsupportedVersion,
    UnknownSuite,
    /// no slot for this unlock (no recovery-code slot, or no passkey slot for the credential).
    NoSlot,
    /// the slot did not unwrap: a wrong code or passkey output, or a changed slot.
    WrongKey,
    /// a record failed authentication.
    Tampered,
    /// a record decrypted but is not valid for its registered dataset.
    DatasetInvalid,
    DuplicateDataset,
}

impl BundleInvalid {
    pub fn code(&self) -> &'static str {
        match self {
            BundleInvalid::Malformed => "malformed",
            BundleInvalid::UnsupportedVersion => "unsupported_version",
            BundleInvalid::UnknownSuite => "unknown_suite",
            BundleInvalid::NoSlot => "no_slot",
            BundleInvalid::WrongKey => "wrong_key",
            BundleInvalid::Tampered => "tampered",
            BundleInvalid::DatasetInvalid => "dataset_invalid",
            BundleInvalid::DuplicateDataset => "duplicate_dataset",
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
