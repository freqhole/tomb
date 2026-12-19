use haruspex::social::{
    AcceptAction, AcceptConditionKind, AcceptRule, KindBounds, NamespaceBounds, PolicyBounds,
    RelayKindOverride, RelayNamespaceRule, SocialPolicy, effective_policy,
};
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
struct Case {
    name: String,
    rules: Vec<AcceptRule>,
    stored_allowed: Vec<AcceptConditionKind>,
    external_allowed: Vec<AcceptConditionKind>,
    stored_minimum: AcceptAction,
    external_minimum: AcceptAction,
    expected: Vec<AcceptRule>,
}

#[test]
fn shared_accept_policy_bounds() {
    let cases: Vec<Case> =
        serde_json::from_str(include_str!("../fixtures/record/social-policy-accept.json")).unwrap();
    assert!(!cases.is_empty());
    for case in cases {
        let mut policy = SocialPolicy::default();
        policy.accept.rules = case.rules;
        policy.app_bounds.allowed_accept_conditions = case.stored_allowed;
        policy.app_bounds.accept_minimum_action = case.stored_minimum;
        let bounds = PolicyBounds {
            allowed_accept_conditions: case.external_allowed,
            accept_minimum_action: case.external_minimum,
            ..PolicyBounds::default()
        };
        let actual = effective_policy(&policy, &bounds)
            .unwrap_or_else(|error| panic!("{}: {error}", case.name));
        assert_eq!(actual.accept.rules, case.expected, "{}", case.name);
    }
}

#[test]
fn shared_tombstone_retention_bounds() {
    #[derive(Deserialize)]
    struct RetentionCase {
        name: String,
        user: Option<u32>,
        stored: Option<u32>,
        external: Option<u32>,
        expected: Option<u32>,
    }

    let cases: Vec<RetentionCase> = serde_json::from_str(include_str!(
        "../fixtures/record/social-policy-retention.json"
    ))
    .unwrap();
    assert!(!cases.is_empty());
    for case in cases {
        let mut policy = SocialPolicy::default();
        policy.tombstones.retain_days = case.user;
        policy.app_bounds.min_tombstone_retain_days = case.stored;
        let bounds = PolicyBounds {
            min_tombstone_retain_days: case.external,
            ..PolicyBounds::default()
        };
        let actual = effective_policy(&policy, &bounds)
            .unwrap_or_else(|error| panic!("{}: {error}", case.name));
        assert_eq!(
            actual.tombstones.retain_days, case.expected,
            "{}",
            case.name
        );
    }
}

#[derive(Deserialize)]
struct RelayCase {
    name: String,
    user_namespaces: RelayNamespaceRule,
    user_kinds: Vec<RelayKindOverride>,
    stored_allowed_namespaces: NamespaceBounds,
    stored_allowed_kinds: KindBounds,
    external_allowed_namespaces: NamespaceBounds,
    external_allowed_kinds: KindBounds,
    expected_namespaces: Option<RelayNamespaceRule>,
    expected_kinds: Option<Vec<RelayKindOverride>>,
    expect_error: bool,
}

#[test]
fn shared_relay_namespace_kind_projection() {
    let cases: Vec<RelayCase> =
        serde_json::from_str(include_str!("../fixtures/record/social-policy-relay.json")).unwrap();
    assert!(!cases.is_empty());
    for case in cases {
        let mut policy = SocialPolicy::default();
        policy.relay.namespaces = case.user_namespaces;
        policy.relay.kinds = case.user_kinds;
        policy.app_bounds.allowed_namespaces = case.stored_allowed_namespaces;
        policy.app_bounds.allowed_kinds = case.stored_allowed_kinds;

        let bounds = PolicyBounds {
            allowed_namespaces: case.external_allowed_namespaces,
            allowed_kinds: case.external_allowed_kinds,
            ..PolicyBounds::default()
        };
        let result = effective_policy(&policy, &bounds);
        if case.expect_error {
            assert!(result.is_err(), "{}", case.name);
            continue;
        }

        let actual = result.unwrap_or_else(|error| panic!("{}: {error}", case.name));
        assert_eq!(
            actual.relay.namespaces,
            case.expected_namespaces.unwrap(),
            "{}",
            case.name
        );
        assert_eq!(
            actual.relay.kinds,
            case.expected_kinds.unwrap(),
            "{}",
            case.name
        );
    }
}

#[test]
fn shared_record_bags_round_trip_independently() {
    let fixture: Value =
        serde_json::from_str(include_str!("../fixtures/record/social-policy-record.json")).unwrap();
    let mut wire = serde_json::to_value(SocialPolicy::default())
        .unwrap()
        .as_object()
        .unwrap()
        .clone();
    wire.extend(fixture.as_object().unwrap().clone());

    let decoded: SocialPolicy = serde_json::from_value(Value::Object(wire.clone())).unwrap();
    let bags = fixture.as_object().unwrap();
    assert_eq!(
        serde_json::to_value(&decoded.ext).unwrap(),
        bags.get("ext").unwrap().clone()
    );
    assert_eq!(
        serde_json::to_value(&decoded.extra).unwrap(),
        bags.get("extra").unwrap().clone()
    );
    assert_eq!(
        decoded.unknown_fields().get("future_social_field"),
        bags.get("future_social_field")
    );
    assert_eq!(serde_json::to_value(decoded).unwrap(), Value::Object(wire));
}
