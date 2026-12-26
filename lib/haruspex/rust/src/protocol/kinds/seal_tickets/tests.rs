use serde_json::{json, Value};

use super::*;
use crate::protocol::{
    decode_with_registry, encode_with_registry, FriendzMessage, RegisteredMessage,
};
use crate::social::{check_ticket_bundles, inline_tickets, FRIEND_TICKETS_MAX_BYTES};

const FIXTURE: &str = include_str!("../../../../fixtures/protocol/seal-tickets/messages.json");

fn fixture() -> Value {
    serde_json::from_str(FIXTURE).unwrap()
}

#[test]
fn seal_tickets_kinds_match_the_fixture() {
    let fixture = fixture();
    for case in fixture["valid"].as_array().unwrap() {
        let decoded = decode_with_registry(case["input"].clone(), SEAL_TICKETS_KINDS)
            .unwrap_or_else(|error| panic!("{}: {error}", case["name"]));
        assert!(
            matches!(decoded, RegisteredMessage::Registered(_)),
            "{}",
            case["name"]
        );
        let encoded = encode_with_registry(&decoded, SEAL_TICKETS_KINDS).unwrap();
        assert_eq!(encoded, case["expect"], "{}", case["name"]);
    }
    for case in fixture["invalid"].as_array().unwrap() {
        assert!(
            decode_with_registry(case["input"].clone(), SEAL_TICKETS_KINDS).is_err(),
            "{}",
            case["name"]
        );
    }
    for case in fixture["passthrough"].as_array().unwrap() {
        let decoded = decode_with_registry(case["input"].clone(), SEAL_TICKETS_KINDS).unwrap();
        assert!(
            matches!(decoded, RegisteredMessage::AppExtension { .. }),
            "{}",
            case["name"]
        );
    }
}

#[test]
fn friend_bodies_carry_tickets_unchanged() {
    for case in fixture()["friend"].as_array().unwrap() {
        let message: FriendzMessage = serde_json::from_value(case["input"].clone())
            .unwrap_or_else(|error| panic!("{}: {error}", case["name"]));
        let encoded = serde_json::to_value(&message).unwrap();
        assert_eq!(
            encoded["tickets"], case["input"]["tickets"],
            "{}",
            case["name"]
        );
    }
}

#[test]
fn the_inline_rule_matches_the_fixture() {
    let fixture = fixture();
    let bundles = fixture["bundles"].as_array().unwrap();
    assert_eq!(FRIEND_TICKETS_MAX_BYTES, 16 * 1024);
    for case in fixture["inline"].as_array().unwrap() {
        let inlined = inline_tickets(
            bundles,
            case["current_suite"].as_str(),
            case["room"].as_u64().unwrap() as usize,
        );
        let mut got = serde_json::Map::new();
        for bundle in &inlined {
            let bytes: Vec<Value> = bundle["tickets"]
                .as_array()
                .unwrap()
                .iter()
                .map(|ticket| ticket["bytes"].clone())
                .collect();
            got.insert(bundle["device"].as_str().unwrap().to_owned(), json!(bytes));
        }
        assert_eq!(Value::Object(got), case["expect"], "{}", case["name"]);
        assert!(
            serde_json::to_vec(&inlined).unwrap().len() <= case["room"].as_u64().unwrap() as usize,
            "{}",
            case["name"]
        );
    }
}

#[test]
fn the_carrier_check_matches_the_fixture() {
    for case in fixture()["check"].as_array().unwrap() {
        let proven: Vec<String> = serde_json::from_value(case["proven"].clone()).unwrap();
        let checked = check_ticket_bundles(
            Some(&case["tickets"]),
            case["sender"].as_str().unwrap(),
            &proven,
        );
        let accepted: Vec<Value> = case["accepted"]
            .as_array()
            .unwrap()
            .iter()
            .map(|index| case["tickets"][index.as_u64().unwrap() as usize].clone())
            .collect();
        assert_eq!(checked.accepted, accepted, "{}", case["name"]);
        assert_eq!(
            serde_json::to_value(&checked.refused).unwrap(),
            case["refused"],
            "{}",
            case["name"]
        );
    }
}
