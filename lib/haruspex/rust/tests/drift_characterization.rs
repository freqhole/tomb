use haruspex::protocol::{BrowseCapability, FriendzMessage, UnsupportedReason};
use serde_json::{json, Value};

fn heartbeat(v: Value) -> Value {
    json!({"type":"heartbeat","v":v,"nodeId":"node-a","username":"alice"})
}

#[test]
fn unknown_fields_are_ignored() {
    let mut input = heartbeat(json!(1));
    input["future"] = json!(1);
    let message: FriendzMessage = serde_json::from_value(input).unwrap();
    assert!(matches!(message, FriendzMessage::Core(_)));
}

#[test]
fn unknown_type_is_unsupported() {
    let message: FriendzMessage = serde_json::from_value(json!({"type":"teleport"})).unwrap();
    assert!(
        matches!(message, FriendzMessage::Unsupported(ref u) if u.reason == UnsupportedReason::UnknownType)
    );
}

#[test]
fn unknown_authorizing_values_fail_closed_except_digest_entries() {
    for (message, field) in [
        (
            json!({"type":"knock-outcome","status":"future-status"}),
            "status",
        ),
        (
            json!({"type":"knock-outcome","status":"accepted","grantedRole":"owner"}),
            "grantedRole",
        ),
        (
            json!({"type":"acl-change","newRole":"superuser"}),
            "newRole",
        ),
        (
            json!({"type":"knock-request","scope":{"kind":"teleport"}}),
            "scope.kind",
        ),
        (
            json!({"type":"knock-request","scope":{"kind":"resource","requestedRole":"owner"}}),
            "scope.requestedRole",
        ),
    ] {
        let parsed: FriendzMessage = serde_json::from_value(message).unwrap();
        assert!(
            matches!(parsed, FriendzMessage::Unsupported(ref u) if matches!(&u.reason, UnsupportedReason::AuthorizingValue { field: f } if f == field))
        );
    }

    let parsed: FriendzMessage = serde_json::from_value(json!({
        "type":"gossip-digest","pendingKnocks":[
            {"knockId":"bad","nodeId":"n1","message":"hi","scope":{"kind":"teleport"},"knockedAt":"2026-01-01T00:00:00Z"},
            {"knockId":"good","nodeId":"n2","message":"hi","scope":{"kind":"browse"},"knockedAt":"2026-01-01T00:00:00Z"}
        ]
    })).unwrap();
    assert!(
        matches!(parsed, FriendzMessage::Core(haruspex::protocol::CoreMessage::GossipDigest { pending_knocks, .. }) if pending_knocks.len() == 1)
    );
}

#[test]
fn unknown_browse_capability_fails_closed_to_knock() {
    let parsed: FriendzMessage = serde_json::from_value(json!({
        "type":"hello","nodeId":"node-a","capabilities":{"browse":"future"}
    }))
    .unwrap();
    assert!(
        matches!(parsed, FriendzMessage::Core(haruspex::protocol::CoreMessage::Hello { capabilities, .. }) if capabilities.browse == BrowseCapability::Knock)
    );
    assert!(serde_json::from_value::<BrowseCapability>(json!(1)).is_err());
}

#[test]
fn missing_maximum_above_maximum_and_invalid_versions_are_distinguished() {
    let mut missing = heartbeat(json!(1));
    missing.as_object_mut().unwrap().remove("v");
    let parsed: FriendzMessage = serde_json::from_value(missing).unwrap();
    assert!(matches!(parsed, FriendzMessage::Core(_)));
    assert!(matches!(
        serde_json::from_value::<FriendzMessage>(heartbeat(json!(1))).unwrap(),
        FriendzMessage::Core(_)
    ));
    assert!(
        matches!(serde_json::from_value::<FriendzMessage>(heartbeat(json!(2))).unwrap(), FriendzMessage::Unsupported(ref u) if u.reason == (UnsupportedReason::Version { v: 2 }))
    );
    for invalid in [json!(-1), json!(1.5), json!("1"), Value::Null] {
        assert!(serde_json::from_value::<FriendzMessage>(heartbeat(invalid)).is_err());
    }
}

#[test]
fn namespaced_extensions_are_preserved_and_non_objects_error() {
    let payload = json!({"type":"other:thing","payload":{"value":1}});
    let parsed: FriendzMessage = serde_json::from_value(payload.clone()).unwrap();
    assert_eq!(parsed.message_type(), "other:thing");
    assert_eq!(serde_json::to_value(parsed).unwrap(), payload);
    assert!(serde_json::from_value::<FriendzMessage>(json!("not an object")).is_err());
}

#[test]
fn unknown_core_fields_do_not_survive_round_trip() {
    let mut input = heartbeat(json!(1));
    input["future"] = json!(1);
    let parsed: FriendzMessage = serde_json::from_value(input).unwrap();
    assert!(serde_json::to_value(parsed)
        .unwrap()
        .get("future")
        .is_none());
}

#[test]
fn unknown_digest_entry_fields_do_not_survive_round_trip() {
    let input = json!({"type":"gossip-digest","pendingKnocks":[{
        "knockId":"knock-1","nodeId":"node-a","message":"hello","scope":{"kind":"browse"},
        "knockedAt":"2026-12-18T00:00:00Z","future":1
    }]});
    let parsed: FriendzMessage = serde_json::from_value(input).unwrap();
    assert!(serde_json::to_value(parsed).unwrap()["pendingKnocks"][0]
        .get("future")
        .is_none());
}
