use crate::friend::{FriendDirection, FriendEdge, FriendStatus, FriendStore};

pub(crate) async fn run_friend_store_suite(store: &dyn FriendStore) {
    upsert_then_get_round_trips(store).await;
    upsert_edge_updates_status_but_keeps_created_at(store).await;
    get_edge_missing_returns_none(store).await;
    list_edges_filters_by_status(store).await;
    remove_edge_deletes_it(store).await;
}

pub(crate) async fn upsert_then_get_round_trips(store: &dyn FriendStore) {
    let pending_edge = edge("node-round-trip", FriendStatus::Pending);
    store.upsert_edge(pending_edge.clone()).await.unwrap();

    let fetched = store.get_edge("node-round-trip").await.unwrap().unwrap();
    assert_eq!(fetched, pending_edge);
    store.remove_edge("node-round-trip").await.unwrap();
}

pub(crate) async fn upsert_edge_updates_status_but_keeps_created_at(store: &dyn FriendStore) {
    store
        .upsert_edge(edge("node-update", FriendStatus::Pending))
        .await
        .unwrap();
    store
        .upsert_edge(FriendEdge {
            created_at: 99,
            updated_at: 5,
            ..edge("node-update", FriendStatus::Accepted)
        })
        .await
        .unwrap();

    let fetched = store.get_edge("node-update").await.unwrap().unwrap();
    assert_eq!(fetched.status, FriendStatus::Accepted);
    assert_eq!(fetched.created_at, 1);
    assert_eq!(fetched.updated_at, 5);
    store.remove_edge("node-update").await.unwrap();
}

pub(crate) async fn get_edge_missing_returns_none(store: &dyn FriendStore) {
    assert!(store.get_edge("node-missing").await.unwrap().is_none());
}

pub(crate) async fn list_edges_filters_by_status(store: &dyn FriendStore) {
    store
        .upsert_edge(edge("node-list-pending", FriendStatus::Pending))
        .await
        .unwrap();
    store
        .upsert_edge(edge("node-list-accepted", FriendStatus::Accepted))
        .await
        .unwrap();

    let pending = store.list_edges(Some(FriendStatus::Pending)).await.unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].node_id, "node-list-pending");

    let all = store.list_edges(None).await.unwrap();
    assert_eq!(all.len(), 2);

    store.remove_edge("node-list-pending").await.unwrap();
    store.remove_edge("node-list-accepted").await.unwrap();
}

pub(crate) async fn remove_edge_deletes_it(store: &dyn FriendStore) {
    store
        .upsert_edge(edge("node-remove", FriendStatus::Pending))
        .await
        .unwrap();
    store.remove_edge("node-remove").await.unwrap();
    assert!(store.get_edge("node-remove").await.unwrap().is_none());
}

fn edge(node_id: &str, status: FriendStatus) -> FriendEdge {
    FriendEdge {
        node_id: node_id.to_string(),
        status,
        direction: FriendDirection::Outbound,
        alias: Some("bestie".to_string()),
        group_name: None,
        created_at: 1,
        updated_at: 1,
    }
}
