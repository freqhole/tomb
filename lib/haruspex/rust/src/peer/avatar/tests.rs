use super::{sqlite::SqliteAvatarStore, MemoryAvatarStore};
use crate::testing::{conformance, open_in_memory};

#[tokio::test]
async fn memory_avatar_store_conformance() {
    conformance::avatar::run(&MemoryAvatarStore::default()).await;
}

#[tokio::test]
async fn sqlite_avatar_store_conformance() {
    conformance::avatar::run(&SqliteAvatarStore::new(open_in_memory().await)).await;
}
