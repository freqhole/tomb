use super::*;
use crate::record::test_extension::TEST_EXTENSION;

#[test]
fn shipped_flat_record_fixtures_migrate_once_to_party_refs_and_presentation() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../fixtures/record/social-records.json"
    ))
    .unwrap();
    let pending: PendingRequest = serde_json::from_value(fixture["pending"].clone()).unwrap();
    assert_eq!(
        pending.from.card.as_ref().unwrap().display_name.as_deref(),
        Some("a")
    );
    let presentation: Value = pending
        .from
        .card
        .as_ref()
        .unwrap()
        .ext
        .get_raw("presentation")
        .cloned()
        .unwrap();
    assert_eq!(presentation["v"], 1);
    assert!(
        serde_json::to_value(pending).unwrap()["from"]["card"]["ext"]["presentation"]["accent"]
            .is_null()
    );
    let outbound: OutboundRequest = serde_json::from_value(fixture["outbound"].clone()).unwrap();
    let relayed: RelayedRequest =
        serde_json::from_value(fixture["relayed_request"].clone()).unwrap();
    let outcome: RelayedOutcome =
        serde_json::from_value(fixture["relayed_outcome"].clone()).unwrap();
    assert_eq!(
        outbound.to.card.as_ref().unwrap().display_name.as_deref(),
        Some("b")
    );
    assert_eq!(
        serde_json::to_value(relayed).unwrap()["from"]["card"]["ext"]["presentation"]["accent"],
        -1
    );
    assert_eq!(
        outcome
            .resolver
            .card
            .as_ref()
            .unwrap()
            .display_name
            .as_deref(),
        Some("b")
    );
    assert!(
        serde_json::to_value(outcome).unwrap()["resolver"]["card"]["ext"]["presentation"]["accent"]
            .is_null()
    );
}

#[test]
fn canonical_party_fixtures_round_trip_in_both_record_directions() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../fixtures/social/party-records.json"
    ))
    .unwrap();
    let mut pending_wire = fixture["pending"].clone();
    pending_wire["ext"]["loam"] = serde_json::json!({"v": 1, "opaque": {"keep": true}});
    let pending: PendingRequest = serde_json::from_value(pending_wire.clone()).unwrap();
    let outbound: OutboundRequest = serde_json::from_value(fixture["outbound"].clone()).unwrap();
    let relayed: RelayedRequest =
        serde_json::from_value(fixture["relayed_request"].clone()).unwrap();
    let outcome: RelayedOutcome =
        serde_json::from_value(fixture["relayed_outcome"].clone()).unwrap();
    assert_eq!(serde_json::to_value(pending).unwrap(), pending_wire);
    assert_eq!(serde_json::to_value(outbound).unwrap(), fixture["outbound"]);
    assert_eq!(
        serde_json::to_value(relayed).unwrap(),
        fixture["relayed_request"]
    );
    assert_eq!(
        serde_json::to_value(outcome).unwrap(),
        fixture["relayed_outcome"]
    );
}

#[test]
fn canonical_party_fields_take_precedence_over_shipped_flat_fields() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../fixtures/social/party-records.json"
    ))
    .unwrap();
    let mut value = fixture["pending"].clone();
    let canonical_key =
        "ed25519-v1:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    value["from"]["key"] = Value::String(canonical_key.to_owned());
    value["from_node_id"] = Value::String(
        "ed25519-v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_owned(),
    );
    value["from_username"] = Value::String("legacy".to_owned());

    let record: PendingRequest = serde_json::from_value(value).unwrap();
    assert_eq!(record.from.key.canonical_text().unwrap(), canonical_key);
    assert_eq!(
        record.from.card.as_ref().unwrap().display_name.as_deref(),
        Some("alice")
    );
    assert!(serde_json::to_value(record)
        .unwrap()
        .get("from_username")
        .is_none());
}

#[test]
fn flat_unknown_body_fields_round_trip_and_are_bounded() {
    let mut value = serde_json::json!({
        "id": "request-1", "rev": 0, "updated_at": 1, "deleted_at": null, "v": 1,
        "ext": {}, "extra": {}, "from": {"key": "ed25519-v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "card": null},
        "request_id": "request-1", "received_at": 1, "status": "future-status",
        "future": {"kept": true}
    });
    let record: PendingRequest = serde_json::from_value(value.clone()).unwrap();
    assert_eq!(
        record.unknown_fields().get("future"),
        Some(&serde_json::json!({"kept": true}))
    );
    assert_eq!(
        serde_json::to_value(&record).unwrap()["future"],
        value["future"]
    );
    value["future"] = serde_json::json!("x".repeat(70_000));
    assert!(serde_json::from_value::<PendingRequest>(value).is_err());
}

#[test]
fn custom_record_limits_cover_body_and_profile_extension_bags() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../fixtures/social/party-records.json"
    ))
    .unwrap();
    let mut value = fixture["pending"].clone();
    value["future_body"] = serde_json::json!("x".repeat(65_527));
    value["from"]["card"]["ext"] = serde_json::json!({"future": {"pad": "x".repeat(65_527)}});
    assert!(serde_json::from_value::<PendingRequest>(value.clone()).is_err());

    let record = Enveloped::<PendingRequestBody>::from_value_with_limits(
        value,
        RecordLimits::new(70_000, 8),
    )
    .unwrap();
    assert!(record.unknown_fields().get("future_body").is_some());
    assert!(record
        .from
        .card
        .as_ref()
        .unwrap()
        .ext
        .get_raw("future")
        .is_some());
}

#[test]
fn custom_registry_is_used_for_record_and_profile_parsing_and_encoding() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../fixtures/social/party-records.json"
    ))
    .unwrap();
    let limits = RecordLimits::default();
    let mut registry = ExtRegistry::standard();
    registry.register(&TEST_EXTENSION).unwrap();
    let mut value = fixture["pending"].clone();
    value["ext"]["test-extension"] = serde_json::json!({"v": 1, "label": "record"});
    value["ext"]["unknown"] = serde_json::json!({"anything": true});
    value["from"]["card"]["ext"]["test-extension"] =
        serde_json::json!({"v": 1, "label": "profile"});
    let mut record =
        PendingRequest::from_value_with_policy(value.clone(), limits, &registry).unwrap();
    assert_eq!(
        record.to_value_with_policy(limits, &registry).unwrap(),
        value
    );
    assert!(record.validate_with_policy(limits, &registry).is_ok());

    record
        .ext
        .set("test-extension", serde_json::json!({"v": 1, "label": 3}));
    assert!(record.to_value_with_policy(limits, &registry).is_err());
    assert!(record
        .to_value_with_policy(limits, &ExtRegistry::standard())
        .is_ok());
    value["ext"]["test-extension"]["label"] = serde_json::json!(3);
    assert!(PendingRequest::from_value_with_policy(value.clone(), limits, &registry).is_err());
    assert!(PendingRequest::from_value_with_limits(value.clone(), limits).is_ok());
    value["ext"]["test-extension"] = serde_json::json!({"v": 2, "future": true});
    value["from"]["card"]["ext"]["test-extension"]["label"] = serde_json::json!(3);
    assert!(PendingRequest::from_value_with_policy(value.clone(), limits, &registry).is_err());
    value["from"]["card"]["ext"]["test-extension"] = serde_json::json!({"v": 2, "future": true});
    let future = PendingRequest::from_value_with_policy(value.clone(), limits, &registry).unwrap();
    assert_eq!(
        future.to_value_with_policy(limits, &registry).unwrap(),
        value
    );

    let mut outbound = fixture["outbound"].clone();
    outbound["ext"]["test-extension"] = serde_json::json!({"v": 1, "label": "wrong kind"});
    assert!(OutboundRequest::from_value_with_policy(outbound, limits, &registry).is_err());
}

#[test]
fn explicit_policy_controls_limits_and_does_not_fall_back_to_standard_serialization() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../fixtures/social/party-records.json"
    ))
    .unwrap();
    let mut value = fixture["pending"].clone();
    value["from"]["card"]["ext"]["presentation"] =
        serde_json::json!({"v": 1, "accent": "application-defined"});
    value["ext"]["unknown"] = serde_json::json!({"deep": {"value": true}});
    let registry = ExtRegistry::new();
    let limits = RecordLimits::new(1_000, 4);
    let record = PendingRequest::from_value_with_policy(value.clone(), limits, &registry).unwrap();
    assert_eq!(
        record.to_value_with_policy(limits, &registry).unwrap(),
        value
    );
    assert!(serde_json::to_value(&record).is_err());
    assert!(PendingRequest::from_value_with_policy(
        value.clone(),
        limits,
        &ExtRegistry::standard()
    )
    .is_err());
    assert!(PendingRequest::from_value_with_policy(
        value.clone(),
        RecordLimits::new(1_000, 2),
        &registry
    )
    .is_err());
    assert!(record
        .to_value_with_policy(RecordLimits::new(1_000, 2), &registry)
        .is_err());
    assert!(
        PendingRequest::from_value_with_policy(value, RecordLimits::new(4, 8), &registry).is_err()
    );
}

#[test]
fn custom_registry_reaches_every_party_in_all_social_body_kinds() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../fixtures/social/party-records.json"
    ))
    .unwrap();
    let mut registry = ExtRegistry::standard();
    registry.register(&TEST_EXTENSION).unwrap();
    let limits = RecordLimits::default();
    macro_rules! check_party {
        ($body:ty, $record:literal, $party:literal) => {{
            let mut value = fixture[$record].clone();
            value[$party]["card"] =
                serde_json::json!({"ext": {"test-extension": {"v": 1, "label": "ok"}}});
            assert!(Enveloped::<$body>::from_value_with_policy(value.clone(), limits, &registry)
                .is_ok());
            value[$party]["card"]["ext"]["test-extension"]["label"] = serde_json::json!(3);
            assert!(Enveloped::<$body>::from_value_with_policy(value, limits, &registry).is_err());
        }};
    }
    check_party!(PendingRequestBody, "pending", "from");
    check_party!(OutboundRequestBody, "outbound", "to");
    check_party!(RelayedRequestBody, "relayed_request", "from");
    check_party!(RelayedRequestBody, "relayed_request", "to");
    check_party!(RelayedOutcomeBody, "relayed_outcome", "from");
    check_party!(RelayedOutcomeBody, "relayed_outcome", "resolver");
}

#[test]
fn custom_limits_include_exact_byte_and_depth_boundaries() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../fixtures/social/party-records.json"
    ))
    .unwrap();
    let mut value = fixture["pending"].clone();
    value["from"]["card"]["ext"] = serde_json::json!({});
    value["ext"] = serde_json::json!({"unknown": {"deep": {"value": true}}});
    let bytes = serde_json::to_vec(&value["ext"]).unwrap().len();
    let registry = ExtRegistry::standard();
    let limits = RecordLimits::new(bytes, 3);
    let record = PendingRequest::from_value_with_policy(value.clone(), limits, &registry).unwrap();
    assert_eq!(
        record.to_value_with_policy(limits, &registry).unwrap(),
        value
    );
    assert!(record
        .to_value_with_policy(RecordLimits::new(bytes - 1, 3), &registry)
        .is_err());
    assert!(record
        .to_value_with_policy(RecordLimits::new(bytes, 2), &registry)
        .is_err());
}
