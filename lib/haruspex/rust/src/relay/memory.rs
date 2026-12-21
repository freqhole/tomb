//! a relay store in a map; for tests and peers that keep nothing across restarts.

use std::collections::HashMap;
use std::sync::Mutex;

use async_trait::async_trait;

use super::policy::{check_put, held_expiry, RelayHeld};
use super::store::{RelayItem, RelayPolicy, RelayPutResult, RelayStore};
use crate::error::StoreError;
use crate::identity::PeerKey;
use crate::social::UnixMillis;

#[derive(Debug, Default)]
pub struct MemoryRelayStore {
    items: Mutex<HashMap<String, RelayItem>>,
}

#[async_trait]
impl RelayStore for MemoryRelayStore {
    async fn put(
        &self,
        item: &RelayItem,
        policy: &RelayPolicy,
    ) -> Result<RelayPutResult, StoreError> {
        let mut items = self.items.lock().expect("relay store lock");
        let count = |matches: &dyn Fn(&RelayItem) -> bool| {
            items.values().filter(|held| matches(held)).count() as u64
        };
        let held = RelayHeld {
            duplicate: items.contains_key(&item.id),
            total: items.len() as u64,
            from_peer: count(&|held| held.handed_by == item.handed_by),
            for_target: count(&|held| held.target == item.target),
        };
        let result = check_put(item, policy, &held);
        if result == RelayPutResult::Stored {
            let stored = RelayItem {
                expires_at: held_expiry(item, policy),
                ..item.clone()
            };
            items.insert(item.id.clone(), stored);
        }
        Ok(result)
    }

    async fn for_target(
        &self,
        target: &PeerKey,
        limit: usize,
    ) -> Result<Vec<RelayItem>, StoreError> {
        let items = self.items.lock().expect("relay store lock");
        let mut held: Vec<_> = items
            .values()
            .filter(|held| &held.target == target)
            .cloned()
            .collect();
        held.sort_by(|a, b| (a.received_at, &a.id).cmp(&(b.received_at, &b.id)));
        held.truncate(limit);
        Ok(held)
    }

    async fn remove(&self, ids: &[String]) -> Result<(), StoreError> {
        let mut items = self.items.lock().expect("relay store lock");
        for id in ids {
            items.remove(id);
        }
        Ok(())
    }

    async fn expire(&self, now: UnixMillis) -> Result<u64, StoreError> {
        let mut items = self.items.lock().expect("relay store lock");
        let before = items.len();
        items.retain(|_, held| held.expires_at > now);
        Ok((before - items.len()) as u64)
    }
}

#[cfg(test)]
mod tests {
    use super::MemoryRelayStore;

    #[tokio::test]
    async fn memory_relay_store_conformance() {
        crate::testing::conformance::relay::run(|| async {
            Box::new(MemoryRelayStore::default()) as _
        })
        .await;
    }
}
