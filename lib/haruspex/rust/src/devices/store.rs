use async_trait::async_trait;

use super::admission::{DeviceAdmission, DeviceLimits};
use super::ops::{DeviceOp, IdentityRef};
use crate::error::StoreError;

/// persists operation evidence, not verified authority. an id keeps its first copy.
#[async_trait]
pub trait DeviceOpStore: Send + Sync {
    /// atomically admits signed evidence against the current history and reports per-operation refusals.
    async fn add(
        &self,
        identity: &IdentityRef,
        ops: &[DeviceOp],
        limits: &DeviceLimits,
    ) -> Result<DeviceAdmission, StoreError>;

    /// rejects the entire batch if any operation names a different identity.
    async fn put(&self, identity: &IdentityRef, ops: &[DeviceOp]) -> Result<(), StoreError> {
        let result = self.add(identity, ops, &DeviceLimits::default()).await?;
        if !result.refused.is_empty() {
            return Err(StoreError::Conflict(format!(
                "{} device operations were over quota",
                result.refused.len()
            )));
        }
        if !result.invalid.is_empty() {
            return Err(StoreError::Conflict(format!(
                "{} invalid device operations",
                result.invalid.len()
            )));
        }
        Ok(())
    }
    /// returns the evidence for one identity, in id order.
    async fn list(&self, identity: &IdentityRef) -> Result<Vec<DeviceOp>, StoreError>;
    /// returns the identities with evidence, in canonical key text order.
    async fn identities(&self) -> Result<Vec<IdentityRef>, StoreError>;
    /// the stored payload bytes of one identity's evidence. the default counts the JSON each
    /// operation is written as; adapters that keep that text count what they hold.
    async fn stored_bytes(&self, identity: &IdentityRef) -> Result<u64, StoreError> {
        let mut bytes = 0;
        for op in self.list(identity).await? {
            bytes += serde_json::to_string(&op)?.len() as u64;
        }
        Ok(bytes)
    }
}

pub(crate) fn check_batch(identity: &IdentityRef, ops: &[DeviceOp]) -> Result<(), StoreError> {
    if ops.iter().any(|op| &op.statement.identity != identity) {
        return Err(StoreError::Conflict(
            "device operation does not belong to the store identity".into(),
        ));
    }
    Ok(())
}
