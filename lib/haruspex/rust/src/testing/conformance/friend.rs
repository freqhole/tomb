use crate::friend::{FriendDirection, FriendEdge, FriendStatus, FriendStore};

pub(crate) async fn run_friend_store_suite(store: &dyn FriendStore) {
    upsert_then_get_round_trips(store).await;
    upsert_edge_updates_status_but_keeps_created_at(store).await;
    get_edge_missing_returns_none(store).await;
    list_edges_filters_by_status(store).await;
    remove_edge_deletes_it(store).await;
    unknown_and_ext_data_survive_a_rewrite(store).await;
    tombstone_keeps_the_id_and_bumps_rev(store).await;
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

pub(crate) async fn unknown_and_ext_data_survive_a_rewrite(store: &dyn FriendStore) {
    let mut edge: FriendEdge = serde_json::from_value(serde_json::json!({
        "node_id": "node-unknown",
        "status": "accepted",
        "direction": "outbound",
        "alias": "bestie",
        "group_name": null,
        "created_at": 1,
        "updated_at": 1,
        "rev": 0,
        "deleted_at": null,
        "v": 1,
        "ext": {
            "skein": {"v": 1, "pinned": true},
            "other": {"x": 1}
        },
        "future_flag": true,
        "future_obj": {"value": 2}
    }))
    .unwrap();
    let original_ext = edge.ext.clone();
    let original_extra = edge.extra.clone();
    store.upsert_edge(edge.clone()).await.unwrap();

    let fetched = store.get_edge("node-unknown").await.unwrap().unwrap();
    assert_eq!(fetched, edge);
    edge = fetched;
    edge.alias = Some("renamed".to_string());
    edge.touch(5);
    store.upsert_edge(edge.clone()).await.unwrap();

    let fetched = store.get_edge("node-unknown").await.unwrap().unwrap();
    assert_eq!(fetched.alias.as_deref(), Some("renamed"));
    assert_eq!(fetched.rev, edge.rev);
    assert_eq!(fetched.rev, 1);
    assert_eq!(fetched.ext, original_ext);
    assert_eq!(fetched.extra, original_extra);
    store.remove_edge("node-unknown").await.unwrap();
}

pub(crate) async fn tombstone_keeps_the_id_and_bumps_rev(store: &dyn FriendStore) {
    let edge = edge("node-tombstone", FriendStatus::Accepted);
    store.upsert_edge(edge.clone()).await.unwrap();

    let mut deleted = store.get_edge("node-tombstone").await.unwrap().unwrap();
    let original_rev = deleted.rev;
    deleted.tombstone(9);
    store.upsert_edge(deleted.clone()).await.unwrap();

    let fetched = store.get_edge("node-tombstone").await.unwrap().unwrap();
    assert_eq!(fetched.node_id, "node-tombstone");
    assert_eq!(fetched.deleted_at, Some(9));
    assert_eq!(fetched.rev, original_rev + 1);
    assert!(fetched.is_deleted());

    let mut repeated = fetched.clone();
    repeated.tombstone(12);
    assert_eq!(repeated.deleted_at, Some(9));
    assert_eq!(repeated.rev, fetched.rev);
    store.upsert_edge(repeated).await.unwrap();
    store.remove_edge("node-tombstone").await.unwrap();
}

fn edge(node_id: &str, status: FriendStatus) -> FriendEdge {
    let mut edge = FriendEdge::new(node_id, status, FriendDirection::Outbound, 1);
    edge.alias = Some("bestie".to_string());
    edge
}
