use serde_json::{json, Value};

use super::*;
use crate::protocol::{decode_with_registry, encode_with_registry, RegisteredMessage};
use crate::relay::RELAY_KINDS;

const FIXTURES: [&str; 2] = [
    include_str!("../../../../fixtures/protocol/relay-items/messages.json"),
    include_str!("../../../../fixtures/relay/v2/messages.json"),
];

fn expand(value: &Value, case: &Value) -> Value {
    let mut out = value.clone();
    let payload = case["payload_repeat_a"]
        .as_u64()
        .map(|count| Value::String("A".repeat(count as usize)));
    if let (Some(payload), Some(slot)) = (&payload, out.get_mut("payload")) {
        *slot = payload.clone();
    }
    if let Some(items) = out.get_mut("items").and_then(Value::as_array_mut) {
        if let Some(count) = case["repeat_items"].as_u64() {
            *items = vec![items[0].clone(); count as usize];
        }
        if let Some(payload) = &payload {
            for item in items.iter_mut() {
                item["payload"] = payload.clone();
            }
        }
    }
    out
}

#[test]
fn relay_items_fixtures_match() {
    for fixture in FIXTURES {
        let fixture: Value = serde_json::from_str(fixture).unwrap();
        for case in fixture["valid"].as_array().unwrap() {
            let decoded = decode_with_registry(expand(&case["input"], case), RELAY_ITEM_KINDS)
                .unwrap_or_else(|error| panic!("{}: {error}", case["name"]));
            assert!(
                matches!(decoded, RegisteredMessage::Registered(_)),
                "{}",
                case["name"]
            );
            let encoded = encode_with_registry(&decoded, RELAY_ITEM_KINDS).unwrap();
            assert_eq!(encoded, expand(&case["expect"], case), "{}", case["name"]);
            if case["name"]
                .as_str()
                .is_some_and(|name| name.contains("exactly 10 MiB"))
            {
                let frame = crate::protocol::codec::encode_message_with_registry(
                    &decoded,
                    RELAY_ITEM_KINDS,
                )
                .unwrap();
                assert!(frame.len() < 16 * 1024 * 1024);
            }
        }
        for case in fixture["invalid"].as_array().unwrap() {
            assert!(
                decode_with_registry(expand(&case["input"], case), RELAY_ITEM_KINDS).is_err(),
                "{}",
                case["name"]
            );
        }
        for case in fixture["passthrough"].as_array().into_iter().flatten() {
            let decoded = decode_with_registry(case["input"].clone(), RELAY_ITEM_KINDS).unwrap();
            assert_eq!(
                decoded,
                RegisteredMessage::AppExtension {
                    message_type: case["input"]["type"].as_str().unwrap().to_string(),
                    payload: case["input"].clone(),
                },
                "{}",
                case["name"]
            );
        }
    }
}

#[test]
fn apps_cannot_register_a_haruspex_kind() {
    let fixture: Value = serde_json::from_str(FIXTURES[0]).unwrap();
    for ty in fixture["reserved"].as_array().unwrap() {
        let ty: &'static str = Box::leak(ty.as_str().unwrap().to_string().into_boxed_str());
        let entry = KindEntry::new(ty, false, 1, decode, encode);
        assert!(decode_with_registry(json!({"type": "heartbeat"}), &[entry]).is_err());
    }
    let app = KindEntry::new("app:relay-note", false, 1, decode, encode);
    assert!(decode_with_registry(json!({"type": "app:other"}), &[app]).is_ok());
}

#[test]
fn every_relay_kind_fits_the_wire() {
    for row in RELAY_KINDS {
        assert!(row.caps.max_payload_bytes <= payload_max(2, row.kind) as u64);
    }
}
