use serde_json::{json, Value};

use super::{friend_payload, read_friend_payload};
use crate::{
    identity::{Ed25519Signer, PeerKey},
    peer::sign_fixture_message,
    protocol::{CoreMessage, FriendzMessage, MAX_RELAY_PAYLOAD_BYTES},
    social::{statement_bytes, ticket_count, UnixMillis},
};

const FIXTURE: &str =
    include_str!("../../../../fixtures/protocol/seal-tickets/friend-tickets.json");

fn core(value: Value) -> CoreMessage {
    match serde_json::from_value(value).unwrap() {
        FriendzMessage::Core(message) => message,
        other => panic!("expected a core message, got {other:?}"),
    }
}

fn signer(fixture: &Value, name: &str) -> Ed25519Signer {
    let seed: [u8; 32] = hex::decode(fixture["keys"][name]["seed"].as_str().unwrap())
        .unwrap()
        .try_into()
        .unwrap();
    Ed25519Signer::from_seed(&seed)
}

fn kind(message: &Value) -> &'static str {
    match message["type"].as_str() {
        Some("friend-request") => "haruspex:friend-request",
        _ => "haruspex:friend-outcome",
    }
}

#[test]
fn tickets_leave_the_signed_statement_unchanged() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let now = UnixMillis::new(fixture["now"].as_i64().unwrap()).unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        let signer = signer(&fixture, case["signer"].as_str().unwrap());
        let to: PeerKey = serde_json::from_value(
            fixture["keys"][case["to"].as_str().unwrap()]["peer_key"].clone(),
        )
        .unwrap();
        let mut plain = core(case["message"].clone());
        let mut with_tickets = case["message"].clone();
        with_tickets["tickets"] = case["tickets"].clone();
        let mut carried = core(with_tickets);

        let binding = sign_fixture_message(&signer, &to, &mut plain, now)
            .unwrap()
            .unwrap();
        let carried_binding = sign_fixture_message(&signer, &to, &mut carried, now)
            .unwrap()
            .unwrap();
        let bytes = statement_bytes(&binding).unwrap();
        assert_eq!(
            bytes,
            statement_bytes(&carried_binding).unwrap(),
            "{}",
            case["name"]
        );
        assert_eq!(
            String::from_utf8(bytes).unwrap(),
            case["statement"].as_str().unwrap(),
            "{}",
            case["name"]
        );
        let signature = serde_json::to_value(plain.friend_signature().unwrap()).unwrap();
        assert_eq!(
            signature,
            serde_json::to_value(carried.friend_signature().unwrap()).unwrap(),
            "{}",
            case["name"]
        );
        assert_eq!(
            serde_json::to_value(&carried).unwrap()["tickets"],
            case["tickets"],
            "{}",
            case["name"]
        );

        let signature = carried.friend_signature().unwrap();
        let payload = friend_payload(&binding, signature, None, &[]).unwrap();
        let payload_with = friend_payload(
            &binding,
            signature,
            None,
            case["tickets"].as_array().unwrap(),
        )
        .unwrap();
        let read = |bytes: &[u8]| {
            read_friend_payload(kind(&case["message"]), bytes, signer.key(), &to)
                .unwrap()
                .unwrap()
        };
        let (old, new) = (read(&payload), read(&payload_with));
        assert_eq!(old.binding, new.binding, "{}", case["name"]);
        assert_eq!(old.tickets, None, "{}", case["name"]);
        assert_eq!(
            new.tickets.as_ref(),
            Some(&case["tickets"]),
            "{}",
            case["name"]
        );
    }
}

#[test]
fn relayed_tickets_are_trimmed_to_the_payload_cap() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let now = UnixMillis::new(fixture["now"].as_i64().unwrap()).unwrap();
    let case = &fixture["cases"][0];
    let signer = signer(&fixture, "requester");
    let to: PeerKey =
        serde_json::from_value(fixture["keys"]["resolver"]["peer_key"].clone()).unwrap();
    let mut message = core(case["message"].clone());
    let binding = sign_fixture_message(&signer, &to, &mut message, now)
        .unwrap()
        .unwrap();
    // five devices of five pq tickets the size of a real one: far past the cap.
    let bundles: Vec<Value> = (0..5)
        .map(|device| {
            let tickets: Vec<Value> = (0..5)
                .map(|_| json!({"bytes": "A".repeat(3632), "kind": "normal", "suite": "mls-pq-1"}))
                .collect();
            json!({"device": format!("d{device}"), "identity": "alice", "tickets": tickets, "v": 1})
        })
        .collect();
    let payload = friend_payload(
        &binding,
        message.friend_signature().unwrap(),
        None,
        &bundles,
    )
    .unwrap();
    assert!(payload.len() <= MAX_RELAY_PAYLOAD_BYTES);
    let read = read_friend_payload("haruspex:friend-request", &payload, signer.key(), &to)
        .unwrap()
        .unwrap();
    let tickets = read.tickets.unwrap();
    let count = ticket_count(tickets.as_array().unwrap());
    assert!((1..25).contains(&count), "{count}");
}
