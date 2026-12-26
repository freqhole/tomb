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
}

pub(crate) fn check_batch(identity: &IdentityRef, ops: &[DeviceOp]) -> Result<(), StoreError> {
    if ops.iter().any(|op| &op.statement.identity != identity) {
        return Err(StoreError::Conflict(
            "device operation does not belong to the store identity".into(),
        ));
    }
    Ok(())
}
