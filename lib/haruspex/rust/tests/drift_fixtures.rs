use std::fs;
use std::path::PathBuf;

use haruspex::protocol::{
    drop_unsupported_digest_entries, haruspex_features, negotiate, peer_relays, CoreMessage,
    FriendzMessage, CORE_MESSAGE_TYPES, MAX_V, RELAY_FEATURE,
};
use serde_json::{Map, Value};

fn drift_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/protocol/drift")
}

fn relay_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/protocol/relay")
}

fn normalize(value: Value) -> Value {
    match value {
        Value::Array(values) => Value::Array(values.into_iter().map(normalize).collect()),
        Value::Object(object) => {
            let normalized: Map<String, Value> = object
                .into_iter()
                .map(|(key, value)| (key, normalize(value)))
                .filter(|(_, value)| !value.as_array().is_some_and(Vec::is_empty))
                .collect();
            Value::Object(normalized)
        }
        other => other,
    }
}

fn load(name: &str) -> Value {
    let path = drift_dir().join(name);
    serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap()
}

const CASES: [&str; 21] = [
    "unknown-field-heartbeat.json",
    "missing-v-profile-request.json",
    "unknown-type-notification.json",
    "unknown-type-request.json",
    "future-version-heartbeat.json",
    "future-version-profile-request.json",
    "unknown-role-knock-outcome.json",
    "unknown-status-knock-outcome.json",
    "unknown-role-acl-change.json",
    "unknown-scope-knock-request.json",
    "unknown-requested-role-knock-request.json",
    "unknown-scope-digest-entry.json",
    "unknown-requested-role-digest-entry.json",
    "unknown-scope-digest-entry-keeps-others.json",
    "unknown-browse-hello.json",
    "malformed-features-hello.json",
    "malformed-agent-hello.json",
    "non-object-agent-hello-ok.json",
    "namespaced-extension.json",
    "non-object-input.json",
    "malformed-known-message.json",
];

#[test]
fn all_drift_fixtures_match_rust_reader_and_reply_semantics() {
    for name in CASES {
        let fixture = load(name);
        let input = fixture["input"].clone();
        let expect = &fixture["expect"];
        let dropped = input
            .as_object()
            .cloned()
            .map(|mut object| drop_unsupported_digest_entries(&mut object))
            .unwrap_or(0);
        if let Some(expected_dropped) = expect.get("droppedEntries") {
            assert_eq!(
                dropped,
                expected_dropped.as_u64().unwrap() as usize,
                "{name}"
            );
        } else {
            assert_eq!(dropped, 0, "{name}");
        }

        let parsed = serde_json::from_value::<FriendzMessage>(input);
        match expect["kind"].as_str().unwrap() {
            "core" => {
                let message = parsed.unwrap_or_else(|error| panic!("{name}: {error}"));
                assert!(matches!(message, FriendzMessage::Core(_)), "{name}");
                assert_eq!(
                    normalize(serde_json::to_value(message).unwrap()),
                    normalize(expect["message"].clone()),
                    "{name}"
                );
            }
            "unsupported" => {
                let message = parsed.unwrap_or_else(|error| panic!("{name}: {error}"));
                let FriendzMessage::Unsupported(unsupported) = message else {
                    panic!("{name}: expected unsupported message");
                };
                assert_eq!(unsupported.message_type, expect["messageType"]);
                assert_eq!(unsupported.reason.as_str(), expect["reason"]);
                if let Some(version) = expect.get("v") {
                    assert!(
                        matches!(unsupported.reason, haruspex::protocol::UnsupportedReason::Version { v } if v == version.as_u64().unwrap())
                    );
                }
                if let Some(field) = expect.get("field") {
                    assert!(
                        matches!(&unsupported.reason, haruspex::protocol::UnsupportedReason::AuthorizingValue { field: actual } if actual == field.as_str().unwrap())
                    );
                }
                match expect["reply"].as_str().unwrap() {
                    "none" => assert!(!unsupported.is_request(), "{name}"),
                    "error" => {
                        assert!(unsupported.is_request(), "{name}");
                        assert_eq!(unsupported.reply_text(), expect["replyText"], "{name}");
                        let reply = CoreMessage::Error {
                            v: 1,
                            code: "unsupported".into(),
                            message: unsupported.reply_text(),
                        };
                        assert_eq!(reply.message_type(), "error");
                    }
                    other => panic!("{name}: unexpected reply expectation {other}"),
                }
            }
            "app-extension" => {
                let message = parsed.unwrap_or_else(|error| panic!("{name}: {error}"));
                assert!(
                    matches!(message, FriendzMessage::AppExtension { ref message_type, .. } if message_type == expect["messageType"].as_str().unwrap())
                );
            }
            "error" => assert!(parsed.is_err(), "{name} should fail parsing"),
            other => panic!("{name}: unknown expected kind {other}"),
        }
    }
}

#[test]
fn max_v_fixture_covers_every_core_kind() {
    let max_v = load("max-v.json");
    let values: std::collections::BTreeMap<String, u8> = serde_json::from_value(max_v).unwrap();
    assert_eq!(MAX_V, 1);
    assert_eq!(values.len(), 19);
    assert_eq!(values.keys().map(String::as_str).collect::<Vec<_>>(), {
        let mut names = CORE_MESSAGE_TYPES.to_vec();
        names.sort_unstable();
        names
    });
    assert!(values.values().all(|version| *version == MAX_V));
}

#[test]
fn relay_fixtures_match_their_expectations() {
    const CASES: [&str; 6] = [
        "gossip-digest-relay.json",
        "gossip-digest-old-shape.json",
        "hello-relay.json",
        "hello-relay-higher-version.json",
        "hello-ok-no-relay.json",
        "unknown-outcome-digest-entry.json",
    ];
    assert_eq!(
        fs::read_dir(relay_dir()).unwrap().count(),
        CASES.len(),
        "relay fixture count"
    );

    for name in CASES {
        let fixture: Value =
            serde_json::from_str(&fs::read_to_string(relay_dir().join(name)).unwrap()).unwrap();
        let input = fixture["input"].clone();
        let expect = &fixture["expect"];
        let mut cleaned = input.as_object().unwrap().clone();
        let dropped = drop_unsupported_digest_entries(&mut cleaned);
        assert_eq!(
            dropped,
            expect
                .get("droppedEntries")
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize,
            "{name}"
        );

        let message: FriendzMessage = serde_json::from_value(Value::Object(cleaned))
            .unwrap_or_else(|error| panic!("{name}: {error}"));
        assert!(matches!(message, FriendzMessage::Core(_)), "{name}");
        assert_eq!(
            normalize(serde_json::to_value(&message).unwrap()),
            normalize(expect["message"].clone()),
            "{name}"
        );

        if name.starts_with("hello") {
            let capabilities: haruspex::protocol::Capabilities =
                serde_json::from_value(input["capabilities"].clone()).unwrap();
            let local = haruspex_features();
            let agreed = negotiate(Some(&local), Some(&capabilities.features));
            let agreed_relay = if peer_relays(&agreed) {
                agreed.supports(RELAY_FEATURE)
            } else {
                None
            };
            assert_eq!(
                agreed_relay,
                expect["agreedRelay"].as_u64().map(|version| version as u32),
                "{name}"
            );
        }

        if name == "gossip-digest-old-shape.json" {
            let FriendzMessage::Core(CoreMessage::GossipDigest {
                pending_friend_requests,
                friend_request_outcomes,
                ..
            }) = message
            else {
                panic!("{name}: expected GossipDigest");
            };
            assert!(pending_friend_requests.is_empty(), "{name}");
            assert!(friend_request_outcomes.is_empty(), "{name}");
        }
    }
}
