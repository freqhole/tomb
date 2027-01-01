use haruspex::identity::{verify_signature, Ed25519Signer, PeerKey, Signature};
use haruspex::social::{
    statement_bytes, FriendRequestOutcomeEvent, IncomingFriendRequest, RelayEvent,
    RelayOriginBinding, RelayOriginVerifier, SignedOriginVerifier,
};
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Deserialize)]
struct Fixture {
    keys: BTreeMap<String, Key>,
    raw: Vec<Raw>,
    statements: Vec<Statement>,
    verify: Vec<Verify>,
}

#[derive(Deserialize)]
struct Key {
    seed: String,
    peer_key: String,
}

#[derive(Deserialize)]
struct Raw {
    name: String,
    peer_key: String,
    message_hex: String,
    signature: Signature,
    valid: bool,
}

#[derive(Deserialize)]
struct Statement {
    name: String,
    signer: String,
    subject: Value,
    canonical_hex: String,
    signature: Signature,
    evidence_id: String,
}

#[derive(Deserialize)]
struct Verify {
    name: String,
    subject: Value,
    signature: Value,
    value_repeat_a: Option<usize>,
    valid: bool,
}

fn fixture() -> Fixture {
    let text = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/fixtures/signing/statements.json"
    ))
    .unwrap();
    serde_json::from_str(&text).unwrap()
}

fn binding(subject: &Value) -> RelayOriginBinding {
    let peer = |field: &str| PeerKey::parse(subject[field].as_str().unwrap()).unwrap();
    let event = subject["event"].clone();
    let event = match subject["kind"].as_str().unwrap() {
        "incoming_friend_request" => {
            RelayEvent::Request(serde_json::from_value::<IncomingFriendRequest>(event).unwrap())
        }
        _ => {
            RelayEvent::Outcome(serde_json::from_value::<FriendRequestOutcomeEvent>(event).unwrap())
        }
    };
    RelayOriginBinding::new(peer("immediate_sender"), peer("target"), event)
}

#[test]
fn signers_derive_the_fixture_keys() {
    for (name, key) in fixture().keys {
        let seed: [u8; 32] = hex::decode(&key.seed).unwrap().try_into().unwrap();
        let signer = Ed25519Signer::from_seed(&seed);
        assert_eq!(
            signer.key().canonical_text().unwrap(),
            key.peer_key,
            "{name}"
        );
    }
}

#[test]
fn raw_signatures_verify_as_the_fixture_says() {
    for case in fixture().raw {
        let message = hex::decode(&case.message_hex).unwrap();
        let valid = PeerKey::parse(&case.peer_key)
            .is_ok_and(|key| verify_signature(&key, &message, &case.signature));
        assert_eq!(valid, case.valid, "{}", case.name);
    }
}

#[test]
fn statements_have_the_fixture_bytes_signatures_and_evidence() {
    let fixture = fixture();
    for case in &fixture.statements {
        let binding = binding(&case.subject);
        let bytes = statement_bytes(&binding).unwrap();
        assert_eq!(hex::encode(&bytes), case.canonical_hex, "{}", case.name);
        let seed: [u8; 32] = hex::decode(&fixture.keys[&case.signer].seed)
            .unwrap()
            .try_into()
            .unwrap();
        assert_eq!(
            Ed25519Signer::from_seed(&seed).sign(&bytes),
            case.signature,
            "{}",
            case.name
        );
        assert_eq!(
            case.signature.evidence_id(),
            case.evidence_id,
            "{}",
            case.name
        );
        let evidence = serde_json::to_vec(&case.signature).unwrap();
        assert!(
            SignedOriginVerifier.verify(&evidence, &binding),
            "{}",
            case.name
        );
    }
}

#[test]
fn the_origin_verifier_agrees_with_every_case() {
    for case in fixture().verify {
        let mut signature = case.signature;
        if let Some(length) = case.value_repeat_a {
            signature["value"] = Value::String("A".repeat(length));
        }
        let evidence = serde_json::to_vec(&signature).unwrap();
        assert_eq!(
            SignedOriginVerifier.verify(&evidence, &binding(&case.subject)),
            case.valid,
            "{}",
            case.name
        );
    }
}
