use std::{fs, path::PathBuf};

use haruspex::{
    friend::FriendEdge,
    protocol::{drop_unsupported_digest_entries, FriendzMessage, UnsupportedReason},
};
use serde_json::Value;

#[test]
fn replay_compat_corpus() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/compat");
    for group in ["current-snapshot", "future", "release-v0.3.32"] {
        let mut files: Vec<_> = fs::read_dir(root.join(group))
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
            .collect();
        files.sort();
        assert!(!files.is_empty(), "{group}: no corpus files");
        for path in files {
            let cases: Vec<Value> = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
            assert!(!cases.is_empty(), "{}: no cases", path.display());
            for case in cases {
                let name = case["name"].as_str().expect("case name");
                let input = case["input"].clone();
                match case["category"].as_str().expect("case category") {
                    "wire" => {
                        let expected = &case["expect"];
                        if expected["sameWire"] == true {
                            assert_eq!(
                                expected["rust"], expected["ts"],
                                "{name}: expected shared wire output"
                            );
                        }
                        let mut object = input.as_object().cloned().unwrap_or_default();
                        assert_eq!(
                            drop_unsupported_digest_entries(&mut object),
                            expected["droppedEntries"].as_u64().unwrap_or(0) as usize,
                            "{name}: dropped entries"
                        );
                        let parsed = serde_json::from_value::<FriendzMessage>(input);
                        match expected["kind"].as_str().expect("expected kind") {
                            "error" => assert!(parsed.is_err(), "{name}: accepted malformed wire"),
                            "unsupported" => {
                                let FriendzMessage::Unsupported(unsupported) = parsed.unwrap()
                                else {
                                    panic!("{name}: expected unsupported");
                                };
                                assert_eq!(
                                    unsupported.message_type, expected["messageType"],
                                    "{name}"
                                );
                                assert_eq!(
                                    unsupported.reason.as_str(),
                                    expected["reason"],
                                    "{name}"
                                );
                                match &unsupported.reason {
                                    UnsupportedReason::Version { v } => {
                                        assert_eq!(*v, expected["v"].as_u64().unwrap(), "{name}")
                                    }
                                    UnsupportedReason::AuthorizingValue { field } => {
                                        assert_eq!(
                                            field,
                                            expected["field"].as_str().unwrap(),
                                            "{name}"
                                        )
                                    }
                                    UnsupportedReason::UnknownType => {}
                                    _ => panic!("{name}: unrecognized unsupported reason"),
                                }
                                match expected["reply"].as_str().unwrap() {
                                    "none" => assert!(!unsupported.is_request(), "{name}"),
                                    "error" => {
                                        assert!(unsupported.is_request(), "{name}");
                                        assert_eq!(
                                            unsupported.reply_text(),
                                            expected["replyText"],
                                            "{name}"
                                        );
                                    }
                                    other => panic!("{name}: unexpected reply {other}"),
                                }
                            }
                            kind @ ("core" | "app-extension") => {
                                let message =
                                    parsed.unwrap_or_else(|error| panic!("{name}: {error}"));
                                assert!(
                                    matches!(
                                        (&message, kind),
                                        (FriendzMessage::Core(_), "core")
                                            | (
                                                FriendzMessage::AppExtension { .. },
                                                "app-extension"
                                            )
                                    ),
                                    "{name}: unexpected message kind"
                                );
                                let encoded = serde_json::to_value(message).unwrap();
                                assert_eq!(encoded, expected["rust"], "{name}: rewrite");
                                let replay: FriendzMessage =
                                    serde_json::from_value(encoded.clone()).unwrap();
                                assert_eq!(
                                    serde_json::to_value(replay).unwrap(),
                                    encoded,
                                    "{name}: second rewrite"
                                );
                            }
                            other => panic!("{name}: unknown kind {other}"),
                        }
                    }
                    "friend-edge" => {
                        let mut edge: FriendEdge = serde_json::from_value(input.clone())
                            .unwrap_or_else(|error| panic!("{name}: {error}"));
                        assert_eq!(
                            serde_json::to_value(&edge).unwrap(),
                            input,
                            "{name}: initial rewrite"
                        );
                        if let Some(alias) = case["edit"].get("alias") {
                            edge.alias = Some(alias.as_str().unwrap().to_string());
                        } else {
                            edge.tombstone(case["edit"]["tombstoneAt"].as_i64().unwrap());
                        }
                        let encoded = serde_json::to_value(edge).unwrap();
                        assert_eq!(encoded, case["expected"], "{name}: edited rewrite");
                        let replay: FriendEdge = serde_json::from_value(encoded.clone()).unwrap();
                        assert_eq!(
                            serde_json::to_value(replay).unwrap(),
                            encoded,
                            "{name}: second rewrite"
                        );
                    }
                    "friend-edge-invalid" => assert!(
                        serde_json::from_value::<FriendEdge>(input).is_err(),
                        "{name}: accepted malformed friend edge"
                    ),
                    other => panic!("{name}: unknown category {other}"),
                }
            }
        }
    }
}
