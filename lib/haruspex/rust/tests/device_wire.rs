use haruspex::protocol::codec::DEVICE_OPS_KINDS;
use haruspex::protocol::{decode_with_registry, encode_with_registry, RegisteredMessage};
use serde_json::{json, Value};

fn fixture() -> Value {
    serde_json::from_str(include_str!("../fixtures/protocol/devices/wire.json")).unwrap()
}

fn round_trip(value: Value) -> Result<Value, serde_json::Error> {
    let message = decode_with_registry(value, DEVICE_OPS_KINDS)?;
    encode_with_registry(&message, DEVICE_OPS_KINDS)
}

#[test]
fn friend_messages_round_trip_bounded_authority_and_ignore_signature_wrapper_fields() {
    let fixture = fixture();
    for kind in fixture["friendTypes"].as_array().unwrap() {
        let mut expected = json!({
            "type": kind,
            "v": 1,
            "fromNodeId": fixture["identity"],
            "signature": { "suite": fixture["signature"]["suite"], "value": fixture["signature"]["value"], "by": fixture["identity"] },
            "authority": vec![fixture["op"].clone(); fixture["authorityMax"].as_u64().unwrap() as usize],
        });
        if kind != "friend-reject" {
            expected["fromUsername"] = json!("nancy");
        }
        let mut incoming = expected.clone();
        incoming["future"] = fixture["extra"]["future"].clone();
        incoming["signature"]["future"] = fixture["extra"]["future"].clone();
        assert_eq!(round_trip(incoming).unwrap(), expected);
        let mut oversized = expected.clone();
        oversized["authority"]
            .as_array_mut()
            .unwrap()
            .push(fixture["op"].clone());
        assert!(round_trip(oversized).is_err());
        for (field, invalid) in [
            ("by", Value::Null),
            ("suite", json!("s".repeat(33))),
            ("value", json!("\u{e9}".repeat(8193))),
        ] {
            let mut incoming = expected.clone();
            incoming["signature"][field] = invalid;
            assert!(round_trip(incoming).is_err(), "{field}");
        }
    }
}

#[test]
fn device_ops_is_a_bounded_registered_kind() {
    let fixture = fixture();
    let expected = json!({
        "type": "haruspex:device-ops", "v": 1, "identity": fixture["identity"],
        "ops": vec![fixture["op"].clone(); fixture["deviceOpsMax"].as_u64().unwrap() as usize],
    });
    let mut incoming = expected.clone();
    incoming["future"] = fixture["extra"]["future"].clone();
    assert_eq!(round_trip(incoming).unwrap(), expected);
    let mut incoming = expected.clone();
    incoming["ops"]
        .as_array_mut()
        .unwrap()
        .push(fixture["op"].clone());
    assert!(round_trip(incoming).is_err());
    let mut incoming = expected;
    incoming["v"] = json!(2);
    assert!(matches!(
        decode_with_registry(incoming, DEVICE_OPS_KINDS).unwrap(),
        RegisteredMessage::Unsupported(_)
    ));
}
