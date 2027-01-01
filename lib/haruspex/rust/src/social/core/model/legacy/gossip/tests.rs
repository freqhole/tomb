use super::*;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

fn resolve_peer(node: &str) -> Result<PeerKey, String> {
    let hex = match node {
        "node-alice" => "a",
        "node-bob" => "b",
        _ => return Err("unknown node".into()),
    };
    PeerKey::parse(&format!("ed25519-v1:{}", hex.repeat(64))).map_err(|error| format!("{error:?}"))
}

fn node_id(key: &PeerKey) -> Result<String, String> {
    match key.canonical_text().map_err(|error| format!("{error:?}"))? {
        key if key == format!("ed25519-v1:{}", "a".repeat(64)) => Ok("node-alice".into()),
        key if key == format!("ed25519-v1:{}", "b".repeat(64)) => Ok("node-bob".into()),
        _ => Err("unknown peer".into()),
    }
}

fn parse_timestamp(value: &str) -> Result<UnixMillis, String> {
    let timestamp = OffsetDateTime::parse(value, &Rfc3339).map_err(|error| error.to_string())?;
    let nanos = timestamp.unix_timestamp_nanos();
    if nanos % 1_000_000 != 0 {
        return Err("timestamp has sub-millisecond precision".into());
    }
    let millis = i64::try_from(nanos / 1_000_000).map_err(|error| error.to_string())?;
    UnixMillis::new(millis).map_err(str::to_owned)
}

fn format_timestamp(value: UnixMillis) -> Result<String, String> {
    OffsetDateTime::from_unix_timestamp_nanos(i128::from(value.get()) * 1_000_000)
        .map_err(|error| error.to_string())?
        .format(&Rfc3339)
        .map_err(|error| error.to_string())
}

#[test]
fn frozen_gossip_entries_round_trip_through_social_records() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../../fixtures/protocol/relay/gossip-digest-relay.json"
    ))
    .unwrap();
    let request_wire = fixture["input"]["pendingFriendRequests"][0].clone();
    let outcome_wire = fixture["input"]["friendRequestOutcomes"][0].clone();
    let limits = RecordLimits::default();
    let registry = ExtRegistry::standard();
    let envelope = Envelope::new("relay-1", 1).unwrap();
    let request_id = RequestId::new("request-1").unwrap();
    let mut request = RelayedRequest::from_gossip(
        &request_wire,
        envelope.clone(),
        request_id.clone(),
        resolve_peer,
        parse_timestamp,
        limits,
        &registry,
    )
    .unwrap();
    assert_eq!(request.request_id, request_id);
    assert_eq!(
        request
            .from
            .card
            .as_ref()
            .unwrap()
            .ext
            .get_raw("presentation"),
        Some(&serde_json::json!({"v": 1, "accent": 16711680}))
    );
    assert_eq!(
        request
            .to_gossip(node_id, format_timestamp, limits, &registry)
            .unwrap(),
        request_wire
    );
    let outcome = RelayedOutcome::from_gossip(
        &outcome_wire,
        envelope,
        request_id,
        resolve_peer,
        parse_timestamp,
        limits,
        &registry,
    )
    .unwrap();
    assert_eq!(
        outcome
            .to_gossip(node_id, format_timestamp, limits, &registry)
            .unwrap(),
        outcome_wire
    );

    request
        .ext
        .set("loam", serde_json::json!({"v": 1, "kept": true}));
    assert!(request
        .to_gossip(node_id, format_timestamp, limits, &registry)
        .is_err());
    assert_eq!(
        request.to_value_with_policy(limits, &registry).unwrap()["ext"]["loam"]["kept"],
        true
    );
    request.ext.remove("loam");
    request
        .to
        .card
        .as_mut()
        .unwrap()
        .ext
        .set("presentation", serde_json::json!({"v": 1, "accent": null}));
    assert!(request
        .to_gossip(node_id, format_timestamp, limits, &registry)
        .is_err());
    request
        .to
        .card
        .as_mut()
        .unwrap()
        .ext
        .set("presentation", serde_json::json!({"v": 1, "accent": 255}));
    request
        .to
        .card
        .as_mut()
        .unwrap()
        .ext
        .set("future", serde_json::json!({"v": 1, "kept": true}));
    assert!(request
        .to_gossip(node_id, format_timestamp, limits, &registry)
        .is_err());
}

#[test]
fn frozen_gossip_requires_resolvable_identity_and_timestamps() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../../fixtures/protocol/relay/gossip-digest-relay.json"
    ))
    .unwrap();
    let mut entry = fixture["input"]["pendingFriendRequests"][0].clone();
    entry["fromNodeId"] = serde_json::json!("unknown-node");
    assert!(RelayedRequest::from_gossip(
        &entry,
        Envelope::new("relay-1", 1).unwrap(),
        RequestId::new("request-1").unwrap(),
        resolve_peer,
        parse_timestamp,
        RecordLimits::default(),
        &ExtRegistry::standard(),
    )
    .is_err());
    entry["fromNodeId"] = serde_json::json!("node-alice");
    entry["requestedAt"] = serde_json::json!("");
    assert!(RelayedRequest::from_gossip(
        &entry,
        Envelope::new("relay-1", 1).unwrap(),
        RequestId::new("request-1").unwrap(),
        resolve_peer,
        parse_timestamp,
        RecordLimits::default(),
        &ExtRegistry::standard(),
    )
    .is_err());
}

#[test]
fn unknown_gossip_fields_round_trip_in_bounded_legacy_bags() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../../fixtures/protocol/relay/gossip-digest-relay.json"
    ))
    .unwrap();
    let unknown: Value = serde_json::from_str(include_str!(
        "../../../../../../fixtures/social/gossip-legacy-fields.json"
    ))
    .unwrap();
    let mut request_wire = fixture["input"]["pendingFriendRequests"][0].clone();
    request_wire
        .as_object_mut()
        .unwrap()
        .extend(unknown["request"].as_object().unwrap().clone());
    let limits = RecordLimits::default();
    let registry = ExtRegistry::standard();
    let mut request = RelayedRequest::from_gossip(
        &request_wire,
        Envelope::new("relay-1", 1).unwrap(),
        RequestId::new("request-1").unwrap(),
        resolve_peer,
        parse_timestamp,
        limits,
        &registry,
    )
    .unwrap();
    assert_eq!(
        request.extra.get(LEGACY_BAG).unwrap()["fields"],
        unknown["request"]
    );
    assert_eq!(
        request
            .to_gossip(node_id, format_timestamp, limits, &registry)
            .unwrap(),
        request_wire
    );
    let stored = request.to_value_with_policy(limits, &registry).unwrap();
    let restored = RelayedRequest::from_value_with_policy(stored, limits, &registry).unwrap();
    assert_eq!(
        restored
            .to_gossip(node_id, format_timestamp, limits, &registry)
            .unwrap(),
        request_wire
    );
    request.extra.insert(
        LEGACY_BAG,
        serde_json::json!({"v": 1, "fields": {"toUsername": "conflict"}}),
    );
    assert!(request
        .to_gossip(node_id, format_timestamp, limits, &registry)
        .is_err());

    let mut outcome_wire = fixture["input"]["friendRequestOutcomes"][0].clone();
    outcome_wire
        .as_object_mut()
        .unwrap()
        .extend(unknown["outcome"].as_object().unwrap().clone());
    let outcome = RelayedOutcome::from_gossip(
        &outcome_wire,
        Envelope::new("outcome-1", 1).unwrap(),
        RequestId::new("request-1").unwrap(),
        resolve_peer,
        parse_timestamp,
        limits,
        &registry,
    )
    .unwrap();
    assert_eq!(
        outcome
            .to_gossip(node_id, format_timestamp, limits, &registry)
            .unwrap(),
        outcome_wire
    );

    request_wire["future"] = serde_json::json!("x".repeat(1_000));
    assert!(RelayedRequest::from_gossip(
        &request_wire,
        Envelope::new("relay-1", 1).unwrap(),
        RequestId::new("request-1").unwrap(),
        resolve_peer,
        parse_timestamp,
        RecordLimits::new(100, 8),
        &registry,
    )
    .is_err());
}
