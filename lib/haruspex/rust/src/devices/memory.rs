use std::collections::BTreeMap;
use std::sync::Mutex;

use async_trait::async_trait;

use super::ops::{DeviceOp, IdentityRef};
use super::store::{check_batch, DeviceOpStore};
use crate::error::StoreError;

#[derive(Debug, Default)]
pub struct MemoryDeviceOpStore {
    held: Mutex<BTreeMap<String, DeviceOp>>,
}

#[async_trait]
impl DeviceOpStore for MemoryDeviceOpStore {
    async fn put(&self, identity: &IdentityRef, ops: &[DeviceOp]) -> Result<(), StoreError> {
        check_batch(identity, ops)?;
        let mut held = self.held.lock().expect("device operation store lock");
        for op in ops {
            held.entry(op.id.clone()).or_insert_with(|| op.clone());
        }
        Ok(())
    }

    async fn list(&self, identity: &IdentityRef) -> Result<Vec<DeviceOp>, StoreError> {
        Ok(self
            .held
            .lock()
            .expect("device operation store lock")
            .values()
            .filter(|op| &op.statement.identity == identity)
            .cloned()
            .collect())
    }

    async fn identities(&self) -> Result<Vec<IdentityRef>, StoreError> {
        let held = self.held.lock().expect("device operation store lock");
        let mut identities = BTreeMap::new();
        for op in held.values() {
            let identity = &op.statement.identity;
            let text = identity
                .canonical_text()
                .map_err(|error| StoreError::Conflict(error.to_string()))?;
            identities.entry(text).or_insert(identity);
        }
        Ok(identities.into_values().cloned().collect())
    }
}
