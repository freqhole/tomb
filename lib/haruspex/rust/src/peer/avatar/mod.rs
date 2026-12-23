//! content-addressed profile pictures. peer exchange uses the store port, not an adapter.
//! remove this module with profile picture exchange; no general blob protocol depends on it.

mod memory;
pub mod sqlite;
#[cfg(test)]
mod tests;

use async_trait::async_trait;

use crate::error::StoreError;

pub use memory::MemoryAvatarStore;

/// stores picture data under its canonical BLAKE3 reference.
#[async_trait]
pub trait AvatarStore: Send + Sync {
    async fn get(&self, hash: &str) -> Result<Option<String>, StoreError>;
    async fn put(&self, hash: &str, data: &str) -> Result<(), StoreError>;
    async fn delete(&self, hash: &str) -> Result<(), StoreError>;
    async fn keys(&self) -> Result<Vec<String>, StoreError>;
}

pub(crate) fn hash(data: &str) -> String {
    format!("blake3:{}", blake3::hash(data.as_bytes()).to_hex())
}
