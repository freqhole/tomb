use haruspex::friend::{FriendDirection, FriendEdge, FriendStatus};
use serde_json::Value;

#[test]
fn friend_edge_preserves_unknown_and_extension_data() {
    let fixture: Value =
        serde_json::from_str(include_str!("../fixtures/record/friend-edge-extra.json")).unwrap();
    let mut edge: FriendEdge = serde_json::from_value(fixture["input"].clone()).unwrap();

    edge.alias = fixture["edit"]["alias"].as_str().map(str::to_string);

    assert_eq!(serde_json::to_value(&edge).unwrap(), fixture["expected"]);
    assert_eq!(
        edge.ext.get::<Value>("skein"),
        Some(serde_json::json!({"v": 1, "color": 255}))
    );
    assert_eq!(edge.ext.get::<Value>("missing"), None);
    assert_eq!(edge.status, FriendStatus::Accepted);
    assert_eq!(edge.direction, FriendDirection::Outbound);
}

#[test]
fn friend_edge_tombstone_matches_fixture() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../fixtures/record/friend-edge-tombstone.json"
    ))
    .unwrap();
    let mut edge: FriendEdge = serde_json::from_value(fixture["input"].clone()).unwrap();

    edge.tombstone(fixture["now"].as_i64().unwrap());

    assert_eq!(serde_json::to_value(edge).unwrap(), fixture["expected"]);
}
