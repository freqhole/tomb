//! a seal store in a map; for tests and peers that keep nothing across restarts.

use std::collections::HashMap;
use std::sync::Mutex;

use async_trait::async_trait;

use super::SealStore;
use crate::error::StoreError;

#[derive(Debug, Default)]
pub struct MemorySealStore(Mutex<HashMap<String, Vec<u8>>>);

#[async_trait]
impl SealStore for MemorySealStore {
    async fn load(&self, device: &str) -> Result<Option<Vec<u8>>, StoreError> {
        Ok(self.0.lock().expect("seal store lock").get(device).cloned())
    }

    async fn save(&self, device: &str, state: &[u8], _now: u64) -> Result<(), StoreError> {
        self.0
            .lock()
            .expect("seal store lock")
            .insert(device.to_string(), state.to_vec());
        Ok(())
    }

    async fn delete(&self, device: &str) -> Result<(), StoreError> {
        self.0.lock().expect("seal store lock").remove(device);
        Ok(())
    }
}
