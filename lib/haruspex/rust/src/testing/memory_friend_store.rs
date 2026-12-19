use std::collections::HashMap;
use std::sync::Mutex;

use async_trait::async_trait;

use crate::error::StoreError;
use crate::friend::{FriendEdge, FriendStatus, FriendStore};

#[derive(Default)]
struct MemoryFriendStore {
    edges: Mutex<HashMap<String, FriendEdge>>,
}

#[async_trait]
impl FriendStore for MemoryFriendStore {
    async fn upsert_edge(&self, mut edge: FriendEdge) -> Result<FriendEdge, StoreError> {
        let mut edges = self.edges.lock().unwrap();
        if let Some(existing) = edges.get(&edge.record_id) {
            edge.created_at = existing.created_at;
        }
        edges.insert(edge.record_id.clone(), edge.clone());
        Ok(edge)
    }

    async fn get_edge(&self, query: &str) -> Result<Option<FriendEdge>, StoreError> {
        let edges = self.edges.lock().unwrap();
        if let Some(edge) = edges.get(query) {
            return Ok(Some(edge.clone()));
        }
        Ok(edges
            .values()
            .find(|edge| {
                edge.iroh_node_id
                    .as_ref()
                    .is_some_and(|node_id| node_id.node_id == query)
            })
            .cloned())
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
        Ok(edges)
    }

    async fn remove_edge(&self, query: &str) -> Result<(), StoreError> {
        let mut edges = self.edges.lock().unwrap();
        if edges.remove(query).is_none() {
            let record_id = edges
                .values()
                .find(|edge| {
                    edge.iroh_node_id
                        .as_ref()
                        .is_some_and(|node_id| node_id.node_id == query)
                })
                .map(|edge| edge.record_id.clone());
            if let Some(record_id) = record_id {
                edges.remove(&record_id);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn memory_store_conforms() {
        let store = MemoryFriendStore::default();
        super::super::conformance::friend::run_friend_store_suite(&store).await;
    }
}
