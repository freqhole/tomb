use crate::friend::{FriendDirection, FriendEdge, FriendStatus, FriendStore};
use crate::identity::foundation::IrohTransport;
use crate::identity::{peer_key_friend_record_id, IrohNodeId, PeerKey, PeerKeyStatus};

pub(crate) async fn run_friend_store_suite(store: &dyn FriendStore) {
    upsert_then_get_round_trips(store).await;
    upsert_edge_updates_status_but_keeps_created_at(store).await;
    get_edge_missing_returns_none(store).await;
    list_edges_filters_by_status(store).await;
    remove_edge_deletes_it(store).await;
    unknown_and_ext_data_survive_a_rewrite(store).await;
    tombstone_keeps_the_id_and_bumps_rev(store).await;
    record_id_and_iroh_lookup(store).await;
    resolved_key_round_trips(store).await;
    matching_iroh_syntax_does_not_resolve_an_unresolved_edge(store).await;
    record_id_precedes_iroh_lookup(store).await;
    fixture_records_survive_rewrite_and_tombstone(store).await;
}

pub(crate) async fn fixture_records_survive_rewrite_and_tombstone(store: &dyn FriendStore) {
    let extra: serde_json::Value = serde_json::from_str(include_str!(
        "../../../fixtures/record/friend-edge-extra.json"
    ))
    .unwrap();
    let mut edge: FriendEdge = serde_json::from_value(extra["input"].clone()).unwrap();
    let record_id = edge.record_id.clone();
    store.upsert_edge(edge.clone()).await.unwrap();
    edge = store.get_edge(&record_id).await.unwrap().unwrap();
    edge.alias = extra["edit"]["alias"].as_str().map(str::to_string);
    store.upsert_edge(edge).await.unwrap();
    let rewritten = store.get_edge(&record_id).await.unwrap().unwrap();
    assert_eq!(serde_json::to_value(rewritten).unwrap(), extra["expected"]);
    store.remove_edge(&record_id).await.unwrap();

    let tombstone: serde_json::Value = serde_json::from_str(include_str!(
        "../../../fixtures/record/friend-edge-tombstone.json"
    ))
    .unwrap();
    let edge: FriendEdge = serde_json::from_value(tombstone["input"].clone()).unwrap();
    let record_id = edge.record_id.clone();
    store.upsert_edge(edge).await.unwrap();
    let mut edge = store.get_edge(&record_id).await.unwrap().unwrap();
    edge.tombstone(tombstone["now"].as_i64().unwrap());
    store.upsert_edge(edge).await.unwrap();
    let deleted = store.get_edge(&record_id).await.unwrap().unwrap();
    assert_eq!(
        serde_json::to_value(deleted).unwrap(),
        tombstone["expected"]
    );
    store.remove_edge(&record_id).await.unwrap();
}

pub(crate) async fn resolved_key_round_trips(store: &dyn FriendStore) {
    let key = PeerKey::parse(&format!("ed25519-v1:{}", "ab".repeat(32))).unwrap();
    let record_id = peer_key_friend_record_id(&key).unwrap();
    let edge = FriendEdge::new(
        &record_id,
        Some(key),
        None,
        FriendStatus::Accepted,
        FriendDirection::Outbound,
        1,
    );
    store.upsert_edge(edge.clone()).await.unwrap();
    let fetched = store.get_edge(&record_id).await.unwrap().unwrap();
    assert_eq!(fetched, edge);
    assert_eq!(fetched.peer_key_status, PeerKeyStatus::Resolved);
    store.remove_edge(&record_id).await.unwrap();
}

pub(crate) async fn matching_iroh_syntax_does_not_resolve_an_unresolved_edge(
    store: &dyn FriendStore,
) {
    let node_id = "ab".repeat(32);
    let record_id = format!("legacy:{}", hex::encode(node_id.as_bytes()));
    let edge = FriendEdge::new(
        &record_id,
        None,
        Some(IrohNodeId {
            transport: IrohTransport::Iroh,
            node_id: node_id.clone(),
        }),
        FriendStatus::Accepted,
        FriendDirection::Outbound,
        1,
    );
    store.upsert_edge(edge.clone()).await.unwrap();

    for query in [&record_id, &node_id] {
        let fetched = store.get_edge(query).await.unwrap().unwrap();
        assert_eq!(fetched.record_id, record_id);
        assert_eq!(fetched.peer_key, None);
        assert_eq!(fetched.peer_key_status, PeerKeyStatus::Unresolved);
        assert_eq!(
            fetched.iroh_node_id.as_ref().map(|id| id.node_id.as_str()),
            Some(node_id.as_str())
        );
    }

    store.remove_edge(&record_id).await.unwrap();
}

pub(crate) async fn record_id_precedes_iroh_lookup(store: &dyn FriendStore) {
    let mut transport_match = edge("transport-owner", FriendStatus::Pending);
    transport_match.iroh_node_id.as_mut().unwrap().node_id = "matching-record".to_string();
    let record_match = edge("matching-record", FriendStatus::Accepted);
    store.upsert_edge(transport_match.clone()).await.unwrap();
    store.upsert_edge(record_match.clone()).await.unwrap();

    assert_eq!(
        store.get_edge("matching-record").await.unwrap(),
        Some(record_match)
    );
    store.remove_edge("matching-record").await.unwrap();
    assert_eq!(
        store.get_edge("matching-record").await.unwrap(),
        Some(transport_match)
    );
    store.remove_edge("matching-record").await.unwrap();
    assert!(store.get_edge("transport-owner").await.unwrap().is_none());
}

pub(crate) async fn record_id_and_iroh_lookup(store: &dyn FriendStore) {
    let edge = edge("stable-record-id", FriendStatus::Pending);
    store.upsert_edge(edge.clone()).await.unwrap();

    assert_eq!(
        store
            .get_edge("stable-record-id")
            .await
            .unwrap()
            .unwrap()
            .record_id,
        "stable-record-id"
    );
    assert_eq!(
        store
            .get_edge("stable-record-id-transport")
            .await
            .unwrap()
            .unwrap()
            .record_id,
        "stable-record-id"
    );
    store
        .remove_edge("stable-record-id-transport")
        .await
        .unwrap();
    assert!(store.get_edge("stable-record-id").await.unwrap().is_none());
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
    assert_eq!(pending[0].record_id, "node-list-pending");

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
        "id": "node-unknown",
        "peer_key": null,
        "peer_key_status": "unresolved",
        "iroh_node_id": {"transport":"iroh","node_id":"node-unknown-transport"},
        "status": "accepted",
        "direction": "outbound",
        "alias": "bestie",
        "tags": [],
        "card": null,
        "last_seen_at": null,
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
    assert_eq!(fetched.record_id, "node-tombstone");
    assert_eq!(fetched.deleted_at, Some(9));
    assert_eq!(fetched.rev, original_rev + 1);
    assert!(fetched.is_deleted());
    assert_eq!(store.list_edges(None).await.unwrap(), vec![fetched.clone()]);
    assert_eq!(
        store
            .list_edges(Some(FriendStatus::Accepted))
            .await
            .unwrap(),
        vec![fetched.clone()]
    );

    let mut repeated = fetched.clone();
    repeated.tombstone(12);
    assert_eq!(repeated.deleted_at, Some(9));
    assert_eq!(repeated.rev, fetched.rev);
    store.upsert_edge(repeated).await.unwrap();
    store.remove_edge("node-tombstone").await.unwrap();
}

fn edge(node_id: &str, status: FriendStatus) -> FriendEdge {
    let mut edge = FriendEdge::new(
        node_id,
        None,
        Some(IrohNodeId {
            transport: IrohTransport::Iroh,
            node_id: format!("{node_id}-transport"),
        }),
        status,
        FriendDirection::Outbound,
        1,
    );
    edge.alias = Some("bestie".to_string());
    edge
}
