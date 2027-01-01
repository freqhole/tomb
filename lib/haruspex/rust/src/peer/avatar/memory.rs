use std::{collections::BTreeMap, sync::Mutex};

use async_trait::async_trait;

use crate::error::StoreError;

use super::AvatarStore;

#[derive(Default)]
pub struct MemoryAvatarStore(Mutex<BTreeMap<String, String>>);

#[async_trait]
impl AvatarStore for MemoryAvatarStore {
    async fn get(&self, hash: &str) -> Result<Option<String>, StoreError> {
        Ok(self.0.lock().unwrap().get(hash).cloned())
    }

    async fn put(&self, hash: &str, data: &str) -> Result<(), StoreError> {
        self.0
            .lock()
            .unwrap()
            .insert(hash.to_owned(), data.to_owned());
        Ok(())
    }

    async fn delete(&self, hash: &str) -> Result<(), StoreError> {
        self.0.lock().unwrap().remove(hash);
        Ok(())
    }

    async fn keys(&self) -> Result<Vec<String>, StoreError> {
        Ok(self.0.lock().unwrap().keys().cloned().collect())
    }
}
