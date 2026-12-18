use haruspex::friend::FriendStatus;
use haruspex::protocol::{BrowseCapability, FriendzMessage, WireKnockScope};
use serde_json::{json, Value};

fn heartbeat(v: Value) -> Value {
    json!({
        "type": "heartbeat",
        "v": v,
        "nodeId": "node-a",
        "username": "alice"
    })
}

#[test]
fn unknown_field_on_known_core_message_is_ignored() {
    let mut input = heartbeat(json!(1));
    input
        .as_object_mut()
        .expect("heartbeat JSON is an object")
        .insert("future".to_string(), json!(1));
    let message: FriendzMessage =
        serde_json::from_value(input).expect("heartbeat with an unknown field should deserialize");

    assert!(matches!(message, FriendzMessage::Core(_)));
}

#[test]
fn unknown_non_namespaced_core_type_is_an_error() {
    let result = serde_json::from_value::<FriendzMessage>(json!({
        "type": "teleport"
    }));

    assert!(result.is_err());
}

#[test]
fn unknown_enum_values_are_errors() {
    assert!(serde_json::from_value::<FriendStatus>(json!("future-status")).is_err());
    assert!(serde_json::from_value::<WireKnockScope>(json!({
        "kind": "future-scope"
    }))
    .is_err());
    assert!(serde_json::from_value::<BrowseCapability>(json!("future-browse")).is_err());
}

#[test]
fn message_version_defaults_to_one_and_accepts_u8_maximum_only() {
    let mut missing_version = heartbeat(json!(1));
    missing_version
        .as_object_mut()
        .expect("heartbeat JSON is an object")
        .remove("v");
    let parsed: FriendzMessage =
        serde_json::from_value(missing_version).expect("a missing version should use the default");
    let serialized = serde_json::to_value(parsed).expect("message should serialize");
    assert_eq!(serialized["v"], json!(1));

    let parsed: FriendzMessage = serde_json::from_value(heartbeat(json!(u8::MAX)))
        .expect("the largest u8 version should deserialize");
    let serialized = serde_json::to_value(parsed).expect("message should serialize");
    assert_eq!(serialized["v"], json!(u8::MAX));

    assert!(
        serde_json::from_value::<FriendzMessage>(heartbeat(json!(u16::from(u8::MAX) + 1))).is_err()
    );
}

#[test]
fn namespaced_extension_requires_an_object_and_preserves_a_valid_payload() {
    let payload = json!({
        "type": "other:thing",
        "payload": {"value": 1}
    });
    let message: FriendzMessage =
        serde_json::from_value(payload.clone()).expect("a namespaced object should deserialize");
    assert_eq!(message.message_type(), "other:thing");
    assert_eq!(serde_json::to_value(message).unwrap(), payload);

    assert!(serde_json::from_value::<FriendzMessage>(json!(["other:thing"])).is_err());
}

#[test]
fn unknown_core_field_does_not_survive_a_round_trip() {
    let mut input = heartbeat(json!(1));
    input
        .as_object_mut()
        .expect("heartbeat JSON is an object")
        .insert("future".to_string(), json!(1));

    let message: FriendzMessage =
        serde_json::from_value(input).expect("heartbeat should deserialize");
    let output = serde_json::to_value(message).expect("heartbeat should serialize");

    assert!(output.get("future").is_none());
}

#[test]
fn unknown_digest_entry_field_does_not_survive_a_round_trip() {
    let input = json!({
        "type": "gossip-digest",
        "pendingKnocks": [{
            "knockId": "knock-1",
            "nodeId": "node-a",
            "message": "hello",
            "scope": {"kind": "browse"},
            "knockedAt": "2026-12-18T00:00:00Z",
            "future": 1
        }]
    });

    let message: FriendzMessage =
        serde_json::from_value(input).expect("digest with an extra field should deserialize");
    let output = serde_json::to_value(message).expect("digest should serialize");

    assert!(output["pendingKnocks"][0].get("future").is_none());
}
