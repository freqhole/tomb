use std::collections::HashMap;
use std::sync::Mutex;

use async_trait::async_trait;

use crate::error::StoreError;
use crate::friend::store::ensure_supported;
use crate::friend::{FriendEdge, FriendStatus, FriendStore};

#[derive(Default)]
struct MemoryFriendStore {
    edges: Mutex<HashMap<String, FriendEdge>>,
}

fn find(edges: &HashMap<String, FriendEdge>, query: &str) -> Option<String> {
    edges
        .get(query)
        .or_else(|| {
            edges.values().find(|edge| {
                edge.iroh_node_id
                    .as_ref()
                    .is_some_and(|node_id| node_id.node_id == query)
            })
        })
        .map(|edge| edge.record_id.clone())
}

#[async_trait]
impl FriendStore for MemoryFriendStore {
    async fn upsert_edge(&self, mut edge: FriendEdge) -> Result<FriendEdge, StoreError> {
        ensure_supported(&edge.record_id, edge.v)?;
        let mut edges = self.edges.lock().unwrap();
        if let Some(existing) = edges.get(&edge.record_id) {
            ensure_supported(&existing.record_id, existing.v)?;
            edge.created_at = existing.created_at;
        }
        edges.insert(edge.record_id.clone(), edge.clone());
        Ok(edge)
    }

    async fn get_edge(&self, query: &str) -> Result<Option<FriendEdge>, StoreError> {
        let edges = self.edges.lock().unwrap();
        if let Some(edge) = find(&edges, query).and_then(|id| edges.get(&id)) {
            ensure_supported(&edge.record_id, edge.v)?;
            return Ok(Some(edge.clone()));
        }
        Ok(None)
    }

    async fn list_edges(
        &self,
        status: Option<FriendStatus>,
    ) -> Result<Vec<FriendEdge>, StoreError> {
        let mut edges: Vec<_> = self
            .edges
            .lock()
            .unwrap()
            .values()
            .filter(|edge| status.is_none_or(|status| edge.status == status))
            .cloned()
            .collect();
        edges.sort_by_key(|edge| std::cmp::Reverse(edge.updated_at));
        for edge in &edges {
            ensure_supported(&edge.record_id, edge.v)?;
        }
        Ok(edges)
    }

    async fn remove_edge(&self, query: &str) -> Result<(), StoreError> {
        let mut edges = self.edges.lock().unwrap();
        if let Some(id) = find(&edges, query) {
            ensure_supported(&id, edges[&id].v)?;
            edges.remove(&id);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::conformance::social_versions::{run_friend_versions, StoredRows};

    #[async_trait]
    impl StoredRows for MemoryFriendStore {
        async fn seed(&self, edge: &FriendEdge) {
            self.edges
                .lock()
                .unwrap()
                .insert(edge.record_id.clone(), edge.clone());
        }

        async fn stored(&self, id: &str) -> Option<(u64, Option<i64>, u32)> {
            self.edges
                .lock()
                .unwrap()
                .get(id)
                .map(|edge| (edge.rev, edge.deleted_at, edge.v))
        }
    }

    #[tokio::test]
    async fn friend_versions() {
        let store = MemoryFriendStore::default();
        run_friend_versions(&store, &store).await;
    }

    #[tokio::test]
    async fn memory_store_conforms() {
        let store = MemoryFriendStore::default();
        super::super::conformance::friend::run_friend_store_suite(&store).await;
    }
}
