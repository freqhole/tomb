use super::*;
use crate::record::MAX_EXTRA_BYTES;
use serde_json::json;

fn peer_text() -> String {
    format!("ed25519-v1:{}", "ab".repeat(32))
}

fn relay_queue_value() -> Value {
    json!({
        "id": "relay-1",
        "rev": 0,
        "updated_at": 1,
        "deleted_at": null,
        "v": 1,
        "ext": {},
        "extra": {},
        "sender": peer_text(),
        "target": peer_text(),
        "item": {"kind": "opaque"}
    })
}

#[test]
fn delta_uses_the_portable_tagged_operation_and_record_shapes() {
    let value = json!({
        "operations": [{
            "op": "upsert",
            "record": {
                "kind": "outbound_request",
                "record": {
                    "id": "request-1",
                    "rev": 0,
                    "updated_at": 1,
                    "deleted_at": null,
                    "v": 1,
                    "ext": {"future": {"v": 2}},
                    "extra": {"future": "kept"},
                    "to": {
                        "key": format!("ed25519-v1:{}", "ab".repeat(32)),
                        "card": {
                            "display_name": "peer",
                            "bio": "",
                            "ext": {"presentation": {"v": 1, "accent": null}}
                        }
                    },
                    "future_body": {"kept": true},
                    "sent_at": 1,
                    "expires_at": null,
                    "status": "pending"
                }
            }
        }],
        "claim": null,
        "rate_windows": [],
        "policy_trace": []
    });
    let delta: SocialDelta = serde_json::from_value(value.clone()).unwrap();
    assert_eq!(serde_json::to_value(delta).unwrap(), value);
}

#[test]
fn tombstone_revision_is_a_safe_integer() {
    let operation = json!({
        "op": "tombstone",
        "record_kind": "pending_request",
        "id": "record-1",
        "expected_rev": super::super::super::MAX_UNIX_MILLIS + 1,
        "deleted_at": 1
    });
    assert!(serde_json::from_value::<DeltaOperation>(operation).is_err());
}

#[test]
fn relay_queue_scope_matches_either_explicit_endpoint() {
    let sender = PeerKey::parse(&peer_text()).unwrap();
    let target = PeerKey::parse(&format!("ed25519-v1:{}", "cd".repeat(32))).unwrap();
    let mut value = relay_queue_value();
    value["target"] = json!(target.canonical_text().unwrap());
    let record =
        SocialRecord::RelayQueueItem(serde_json::from_value::<RelayQueueItem>(value).unwrap());
    assert!(record.peer_matches(std::slice::from_ref(&sender)));
    assert!(record.peer_matches(std::slice::from_ref(&target)));
    assert!(record.peer_matches(&[sender, target]));
    assert!(!record.peer_matches(&[]));
    let unrelated = PeerKey::parse(&format!("ed25519-v1:{}", "ef".repeat(32))).unwrap();
    assert!(!record.peer_matches(&[unrelated]));
}

#[test]
fn relay_queue_rejects_dropped_bags_on_read_and_write() {
    let mut portable = relay_queue_value();
    portable["ext"] = json!({"app": {"kept": true}});
    portable["extra"] = json!({"future": "kept"});
    let record: RelayQueueItem = serde_json::from_value(portable.clone()).unwrap();
    assert_eq!(serde_json::to_value(record).unwrap(), portable);

    for field in ["ext", "extra"] {
        let mut value = relay_queue_value();
        value[field] = json!({"oversized": "x".repeat(MAX_EXTRA_BYTES)});
        assert!(
            serde_json::from_value::<RelayQueueItem>(value).is_err(),
            "dropped {field} was accepted"
        );
    }

    let mut record: RelayQueueItem = serde_json::from_value(relay_queue_value()).unwrap();
    record.ext = serde_json::from_value(json!({
        "oversized": "x".repeat(MAX_EXTRA_BYTES)
    }))
    .unwrap();
    assert!(record.ext.was_dropped());
    assert!(serde_json::to_value(&record).is_err());

    record.ext = Ext::new();
    record.extra = serde_json::from_value(json!({
        "oversized": "x".repeat(MAX_EXTRA_BYTES)
    }))
    .unwrap();
    assert!(record.extra.was_dropped());
    assert!(serde_json::to_value(&record).is_err());
}

#[test]
fn unknown_social_record_round_trips_without_a_known_kind_match() {
    let record = SocialRecord::Unknown {
        kind: "future.social.kind".to_owned(),
        id: "future-record".to_owned(),
        revision: 2,
        updated_at: 7,
        deleted_at: None,
        v: 3,
        value: json!({"opaque": ["kept", 4]}),
    };
    let wire = serde_json::to_value(&record).unwrap();
    let decoded: SocialRecord = serde_json::from_value(wire).unwrap();
    assert_eq!(record, decoded);
}

#[test]
fn social_record_rejects_dropped_bags_on_read_and_write() {
    let outbound = json!({
        "id": "request-1",
        "rev": 0,
        "updated_at": 1,
        "deleted_at": null,
        "v": 1,
        "ext": {},
        "extra": {},
        "to": {
            "key": peer_text(),
            "card": {
                "display_name": "peer",
                "bio": "",
                "ext": {"presentation": {"v": 1, "accent": null}}
            }
        },
        "sent_at": 1,
        "expires_at": null,
        "status": "pending"
    });
    let mut outbound = outbound;
    outbound["extra"] = json!({"future": "kept"});
    let portable_wire = json!({
        "kind": "outbound_request",
        "record": outbound.clone()
    });
    let portable: SocialRecord = serde_json::from_value(portable_wire.clone()).unwrap();
    assert_eq!(serde_json::to_value(portable).unwrap(), portable_wire);

    for field in ["ext", "extra"] {
        let mut wire = json!({
            "kind": "outbound_request",
            "record": outbound.clone()
        });
        wire["record"][field] = json!({"oversized": "x".repeat(MAX_EXTRA_BYTES)});
        assert!(
            serde_json::from_value::<SocialRecord>(wire).is_err(),
            "dropped {field} was accepted"
        );
    }

    let mut record: SocialRecord = serde_json::from_value(json!({
        "kind": "outbound_request",
        "record": outbound
    }))
    .unwrap();
    {
        let SocialRecord::OutboundRequest(request) = &mut record else {
            unreachable!();
        };
        request.ext = serde_json::from_value(json!({
            "oversized": "x".repeat(MAX_EXTRA_BYTES)
        }))
        .unwrap();
        assert!(request.ext.was_dropped());
    }
    assert!(serde_json::to_value(&record).is_err());

    {
        let SocialRecord::OutboundRequest(request) = &mut record else {
            unreachable!();
        };
        request.ext = Ext::new();
        request.extra = serde_json::from_value(json!({
            "oversized": "x".repeat(MAX_EXTRA_BYTES)
        }))
        .unwrap();
        assert!(request.extra.was_dropped());
    }
    assert!(serde_json::to_value(&record).is_err());
}
