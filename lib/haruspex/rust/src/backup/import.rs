//! `import`: serialized bundle bytes in, plaintext datasets out (pure). any failure returns a
//! typed reason and nothing; there is no partial import.

use serde_json::Value;
use uuid::Uuid;

use super::build::record_aad;
use super::bundle::{is_suite, open, DatasetKey, EncryptedBundle, KeySlot, AES_GCM, BUNDLE_V};
use super::slots::open_slot;
use super::{BackupError, BundleInvalid, DatasetRegistry, Datasets, SizePolicy, Unlock};

/// an opened bundle. `key` and `slots` let the restored device build the next bundle; datasets
/// no local registration knows are kept as they are.
#[derive(Debug, Clone)]
#[non_exhaustive]
pub struct Imported {
    pub bundle_id: Uuid,
    pub identity_id: Uuid,
    pub created_at: u64,
    pub generation: u64,
    pub key: DatasetKey,
    pub slots: Vec<KeySlot>,
    pub datasets: Datasets,
}

pub fn import(
    bytes: &[u8],
    unlock: &Unlock,
    registry: &DatasetRegistry,
    policy: &SizePolicy,
) -> Result<Imported, BackupError> {
    if bytes.len() > policy.max_bundle_bytes {
        return Err(BackupError::TooLarge {
            dataset: None,
            bytes: bytes.len(),
            cap: policy.max_bundle_bytes,
        });
    }
    let value: Value = serde_json::from_slice(bytes).map_err(|_| BundleInvalid::Malformed)?;
    match value.get("v").and_then(Value::as_u64) {
        Some(v) if v == u64::from(BUNDLE_V) => {}
        Some(_) => return Err(BundleInvalid::UnsupportedVersion.into()),
        None => return Err(BundleInvalid::Malformed.into()),
    }
    let bundle: EncryptedBundle =
        serde_json::from_value(value).map_err(|_| BundleInvalid::Malformed)?;
    if !is_suite(&bundle.ciphertext_suite, AES_GCM) {
        return Err(BundleInvalid::UnknownSuite.into());
    }
    let key = open_slot(&bundle.slots, unlock)?;
    let mut datasets = Datasets::new();
    for record in &bundle.records {
        if !is_suite(&record.suite, AES_GCM) {
            return Err(BundleInvalid::UnknownSuite.into());
        }
        if record.generation != bundle.generation {
            return Err(BundleInvalid::Malformed.into());
        }
        if datasets.contains_key(&record.dataset) {
            return Err(BundleInvalid::DuplicateDataset.into());
        }
        let aad = record_aad(bundle.bundle_id, record);
        let plain = open(
            key.as_bytes(),
            &record.nonce,
            &record.ciphertext,
            &aad,
            BundleInvalid::Tampered,
        )?;
        let value: Value =
            serde_json::from_slice(&plain).map_err(|_| BundleInvalid::DatasetInvalid)?;
        if let Some(spec) = registry.get(&record.dataset) {
            if plain.len() > spec.max_bytes || !(spec.validate)(&value) {
                return Err(BundleInvalid::DatasetInvalid.into());
            }
        }
        datasets.insert(record.dataset.clone(), value);
    }
    Ok(Imported {
        bundle_id: bundle.bundle_id,
        identity_id: bundle.identity_id,
        created_at: bundle.created_at,
        generation: bundle.generation,
        key,
        slots: bundle.slots,
        datasets,
    })
}
