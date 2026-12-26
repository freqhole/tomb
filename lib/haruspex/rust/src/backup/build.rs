//! `build`: plaintext datasets in, serialized bundle bytes out (pure; randomness injected).

use uuid::Uuid;

use super::bundle::{
    seal, suite, tuple, DatasetKey, EncryptedBundle, EncryptedRecord, KeySlot, AES_GCM, BUNDLE_V,
};
use super::{BackupError, BackupRng, DatasetRegistry, Datasets, SizePolicy};
use crate::record::{canonical_json, Ext, Extra};

const RECORD_AAD: &str = "haruspex-bundle-record";

/// one bundle's inputs: the stores' datasets, the current dataset key and its slots.
#[derive(Debug, Clone)]
pub struct BuildInput<'a> {
    pub identity_id: Uuid,
    /// unix milliseconds.
    pub created_at: u64,
    pub generation: u64,
    pub key: &'a DatasetKey,
    pub slots: &'a [KeySlot],
    pub datasets: &'a Datasets,
}

pub(crate) fn record_aad(bundle_id: Uuid, record: &EncryptedRecord) -> Vec<u8> {
    tuple(&[
        RECORD_AAD,
        &BUNDLE_V.to_string(),
        &bundle_id.to_string(),
        &record.dataset,
        &record.record_id,
        &record.generation.to_string(),
    ])
}

/// encrypts one record per dataset (the record id is the dataset name) and serializes the
/// bundle as canonical json. draws the bundle id (16 bytes, a v4 uuid), then one 12-byte nonce
/// per dataset in name order. a light policy leaves out the datasets not marked light.
pub fn build(
    input: &BuildInput,
    registry: &DatasetRegistry,
    policy: &SizePolicy,
    rng: &mut BackupRng,
) -> Result<Vec<u8>, BackupError> {
    let mut plain = Vec::new();
    for (dataset, value) in input.datasets {
        let spec = registry
            .get(dataset)
            .ok_or_else(|| BackupError::UnknownDataset(dataset.clone()))?;
        if policy.light && !spec.light {
            continue;
        }
        let json = canonical_json(value).expect("json values serialize");
        if json.len() > spec.max_bytes {
            return Err(BackupError::TooLarge {
                dataset: Some(dataset.clone()),
                bytes: json.len(),
                cap: spec.max_bytes,
            });
        }
        plain.push((dataset, json));
    }
    let bundle_id = uuid::Builder::from_random_bytes(rng.draw()).into_uuid();
    let records = plain
        .into_iter()
        .map(|(dataset, json)| {
            let mut record = EncryptedRecord {
                record_id: dataset.clone(),
                dataset: dataset.clone(),
                generation: input.generation,
                suite: suite(AES_GCM),
                nonce: rng.draw(),
                ciphertext: Vec::new(),
            };
            let aad = record_aad(bundle_id, &record);
            record.ciphertext = seal(input.key.as_bytes(), &record.nonce, json.as_bytes(), &aad);
            record
        })
        .collect();
    let bundle = EncryptedBundle {
        v: BUNDLE_V,
        bundle_id,
        identity_id: input.identity_id,
        created_at: input.created_at,
        generation: input.generation,
        ciphertext_suite: suite(AES_GCM),
        slots: input.slots.to_vec(),
        records,
        ext: Ext::new(),
        extra: Extra::new(),
    };
    let value = serde_json::to_value(&bundle).expect("a bundle serializes");
    let bytes = canonical_json(&value)
        .expect("json values serialize")
        .into_bytes();
    if bytes.len() > policy.max_bundle_bytes {
        return Err(BackupError::TooLarge {
            dataset: None,
            bytes: bytes.len(),
            cap: policy.max_bundle_bytes,
        });
    }
    Ok(bytes)
}
