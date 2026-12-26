use std::collections::{HashMap, HashSet};

use super::ops::{DeviceOp, DeviceOpKind, IdentityRef};
use super::replay::{inspect, MAX_DEVICE_HISTORY};
use super::store::check_batch;
use crate::error::StoreError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub struct DeviceLimits {
    pub ops_per_signer: usize,
    pub adds_per_signer: usize,
    pub ops_per_identity: usize,
    pub keys_per_identity: usize,
}

impl Default for DeviceLimits {
    fn default() -> Self {
        Self {
            ops_per_signer: 64,
            adds_per_signer: 16,
            ops_per_identity: 512,
            keys_per_identity: 128,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum DeviceQuota {
    OpsPerSigner,
    AddsPerSigner,
    OpsPerIdentity,
    KeysPerIdentity,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct DeviceQuotaRefusal {
    pub id: String,
    pub limit: DeviceQuota,
}

impl DeviceQuotaRefusal {
    pub const FINDING: &str = "device_ops_over_quota";
}

#[derive(Debug, Default)]
#[non_exhaustive]
pub struct DeviceAdmission {
    pub accepted: Vec<DeviceOp>,
    pub refused: Vec<DeviceQuotaRefusal>,
    pub invalid: Vec<String>,
}

#[derive(Default)]
struct Usage<'a> {
    signers: HashMap<&'a IdentityRef, (usize, usize)>,
    keys: HashSet<&'a IdentityRef>,
    total: usize,
}

impl<'a> Usage<'a> {
    fn count(&mut self, op: &'a DeviceOp) {
        let statement = &op.statement;
        let signer = self.signers.entry(&statement.by).or_default();
        signer.0 += 1;
        self.total += 1;
        if statement.kind == DeviceOpKind::AddKey {
            signer.1 += 1;
            self.keys.insert(&statement.key);
        }
    }

    fn quota(&self, op: &DeviceOp, limits: &DeviceLimits, held: usize) -> Option<DeviceQuota> {
        let statement = &op.statement;
        let (ops, adds) = self.signers.get(&statement.by).copied().unwrap_or_default();
        let add = statement.kind == DeviceOpKind::AddKey;
        if ops >= limits.ops_per_signer {
            Some(DeviceQuota::OpsPerSigner)
        } else if add && adds >= limits.adds_per_signer {
            Some(DeviceQuota::AddsPerSigner)
        } else if self.total >= limits.ops_per_identity || held >= MAX_DEVICE_HISTORY - 1 {
            Some(DeviceQuota::OpsPerIdentity)
        } else if add
            && !self.keys.contains(&statement.key)
            && self.keys.len() >= limits.keys_per_identity
        {
            Some(DeviceQuota::KeysPerIdentity)
        } else {
            None
        }
    }
}

/// per-signer limits isolate one key's usage. identity-wide limits are first come, with no reserved capacity.
pub fn admit_device_ops(
    identity: &IdentityRef,
    stored: &[DeviceOp],
    incoming: &[DeviceOp],
    limits: &DeviceLimits,
) -> Result<DeviceAdmission, StoreError> {
    check_batch(identity, incoming)?;
    if limits.ops_per_identity >= MAX_DEVICE_HISTORY {
        return Err(StoreError::Conflict("invalid device limits".into()));
    }
    let mut known = HashSet::new();
    let mut counted = HashSet::new();
    let mut usage = Usage::default();
    for op in stored
        .iter()
        .filter(|op| &op.statement.identity == identity)
    {
        known.insert(&op.id);
        if !counted.contains(&op.id) && inspect(op).1.is_none() {
            counted.insert(&op.id);
            usage.count(op);
        }
    }
    let mut result = DeviceAdmission::default();
    for op in incoming {
        if known.contains(&op.id) {
            result.accepted.push(op.clone());
        } else if inspect(op).1.is_some() {
            result.invalid.push(op.id.clone());
        } else if let Some(limit) = usage.quota(op, limits, known.len()) {
            result.refused.push(DeviceQuotaRefusal {
                id: op.id.clone(),
                limit,
            });
        } else {
            known.insert(&op.id);
            usage.count(op);
            result.accepted.push(op.clone());
        }
    }
    Ok(result)
}
