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
        if let Some(existing) = edges.get(&edge.node_id) {
            edge.created_at = existing.created_at;
        }
        edges.insert(edge.node_id.clone(), edge.clone());
        Ok(edge)
    }

    async fn get_edge(&self, node_id: &str) -> Result<Option<FriendEdge>, StoreError> {
        Ok(self.edges.lock().unwrap().get(node_id).cloned())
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
        edges.sort_by(|left, right| right.updated_at.cmp(&left.updated_at));
        Ok(edges)
    }

    async fn remove_edge(&self, node_id: &str) -> Result<(), StoreError> {
        self.edges.lock().unwrap().remove(node_id);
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
