//! where a device's sealed state is kept between runs: one opaque snapshot per device, replaced
//! after every operation that changes it. adapters: memory here, sqlite in `seal::sqlite`,
//! indexeddb in ts, all behind the conformance suite in `testing::conformance::seal`. the
//! snapshot holds private keys and must be deleted for real when the library deletes key material
//! (that is how forward secrecy survives a restart).

mod memory;

use async_trait::async_trait;

use crate::error::StoreError;

pub use memory::MemorySealStore;

#[async_trait]
pub trait SealStore: Send + Sync {
    async fn load(&self, device: &str) -> Result<Option<Vec<u8>>, StoreError>;
    /// replaces the device's snapshot; `now` is milliseconds, kept as the write time.
    async fn save(&self, device: &str, state: &[u8], now: u64) -> Result<(), StoreError>;
    async fn delete(&self, device: &str) -> Result<(), StoreError>;
}
