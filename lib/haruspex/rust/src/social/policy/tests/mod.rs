use super::*;
use crate::acl::Role;

mod defaults;

fn rule(condition: AcceptCondition, action: AcceptAction) -> AcceptRule {
    AcceptRule {
        r#when: condition,
        r#then: action,
    }
}

fn kind(namespace: Option<&str>, name: &str, rule: RelayKindRule) -> RelayKindOverride {
    RelayKindOverride {
        namespace: namespace.map(str::to_owned),
        kind: name.to_owned(),
        rule,
    }
}

#[test]
fn groups_any_and_only() {
    let mut policy = SocialPolicy::default();
    policy.relay.scope = RelayScope::Groups {
        ids: vec!["home".into(), "work".into()],
    };
    let any = effective_policy(&policy, &PolicyBounds::default()).unwrap();
    assert_eq!(
        any.relay.scope,
        RelayScope::Groups {
            ids: vec!["home".into(), "work".into()]
        }
    );

    let mut bounds = PolicyBounds::default();
    bounds.relay_scope.groups = GroupIdBounds::Only {
        ids: vec!["home".into()],
    };
    let only = effective_policy(&policy, &bounds).unwrap();
    assert_eq!(
        only.relay.scope,
        RelayScope::Groups {
            ids: vec!["home".into()]
        }
    );
    assert_eq!(only.trace[0].field, "relay.scope.ids");
    assert_eq!(only.trace[0].effective_value, serde_json::json!(["home"]));
}

#[test]
fn drop_wins() {
    let mut policy = SocialPolicy::default();
    policy.relay.namespaces.default_rule = RelayKindRule::PassThrough;
    policy
        .relay
        .namespaces
        .overrides
        .insert("music".into(), RelayKindRule::PassThrough);
    policy.relay.kinds = vec![kind(Some("music"), "track", RelayKindRule::PassThrough)];

    let mut bounds = PolicyBounds::default();
    bounds.allowed_namespaces.default_rule = RelayKindRule::PassThrough;
    bounds
        .allowed_namespaces
        .overrides
        .insert("music".into(), RelayKindRule::Drop);
    bounds.allowed_kinds.default_rule = RelayKindRule::PassThrough;
    bounds.allowed_kinds.overrides = vec![kind(Some("music"), "track", RelayKindRule::PassThrough)];
    policy.app_bounds = bounds.clone();
    bounds.allowed_kinds.overrides[0].rule = RelayKindRule::Drop;

    let effective = effective_policy(&policy, &bounds).unwrap();
    assert_eq!(
        effective.relay.namespaces.overrides.get("music"),
        Some(&RelayKindRule::Drop)
    );
    assert_eq!(effective.relay.kinds[0].rule, RelayKindRule::Drop);

    let mut permissive_bounds = PolicyBounds::default();
    permissive_bounds.allowed_namespaces.default_rule = RelayKindRule::PassThrough;
    permissive_bounds
        .allowed_namespaces
        .overrides
        .insert("music".into(), RelayKindRule::PassThrough);
    permissive_bounds.allowed_kinds.default_rule = RelayKindRule::PassThrough;
    permissive_bounds.allowed_kinds.overrides =
        vec![kind(Some("music"), "track", RelayKindRule::PassThrough)];
    policy.app_bounds = permissive_bounds.clone();
    policy
        .relay
        .namespaces
        .overrides
        .insert("music".into(), RelayKindRule::Drop);
    let user_namespace_drop = effective_policy(&policy, &permissive_bounds).unwrap();
    assert_eq!(
        user_namespace_drop.relay.namespaces.overrides.get("music"),
        Some(&RelayKindRule::Drop)
    );
    assert_eq!(user_namespace_drop.relay.kinds[0].rule, RelayKindRule::Drop);

    policy
        .relay
        .namespaces
        .overrides
        .insert("music".into(), RelayKindRule::PassThrough);
    policy.relay.kinds[0].rule = RelayKindRule::Drop;
    let user_kind_drop = effective_policy(&policy, &permissive_bounds).unwrap();
    assert_eq!(
        user_kind_drop.relay.namespaces.overrides.get("music"),
        Some(&RelayKindRule::PassThrough)
    );
    assert_eq!(user_kind_drop.relay.kinds[0].rule, RelayKindRule::Drop);
}

#[test]
fn kind_default_drop_blocks_unknown_namespaced_kinds() {
    let mut policy = SocialPolicy::default();
    policy.relay.namespaces.default_rule = RelayKindRule::PassThrough;
    policy
        .relay
        .namespaces
        .overrides
        .insert("music".into(), RelayKindRule::PassThrough);

    let mut bounds = PolicyBounds::default();
    bounds.allowed_namespaces.default_rule = RelayKindRule::PassThrough;
    bounds
        .allowed_namespaces
        .overrides
        .insert("music".into(), RelayKindRule::PassThrough);
    policy.app_bounds = bounds.clone();

    let projected = effective_policy(&policy, &bounds).unwrap();
    assert_eq!(projected.relay.namespaces.default_rule, RelayKindRule::Drop);
    assert_eq!(
        projected.relay.namespaces.overrides.get("music"),
        Some(&RelayKindRule::Drop)
    );
    assert!(!projected
        .relay
        .kinds
        .iter()
        .any(|rule| rule.namespace.as_deref() == Some("music")));

    bounds
        .allowed_kinds
        .overrides
        .push(kind(Some("music"), "track", RelayKindRule::PassThrough));
    policy.app_bounds = bounds.clone();
    policy
        .relay
        .kinds
        .push(kind(Some("music"), "track", RelayKindRule::PassThrough));
    let error = effective_policy(&policy, &bounds).unwrap_err();
    assert!(matches!(
        error,
        PolicyValidationError::InvalidField { ref field, ref reason }
            if field == "relay.kinds" && reason.contains("cannot be represented")
    ));
}

#[test]
fn trace_original_rule_indices() {
    let mut policy = SocialPolicy::default();
    policy.accept.rules = vec![
        rule(AcceptCondition::ValidInviteCode {}, AcceptAction::Ignore),
        rule(AcceptCondition::IsFriend {}, AcceptAction::Accept),
    ];
    let bounds = PolicyBounds {
        allowed_accept_conditions: vec![AcceptConditionKind::IsFriend],
        accept_minimum_action: AcceptAction::Reject,
        ..Default::default()
    };

    let effective = effective_policy(&policy, &bounds).unwrap();
    assert_eq!(effective.accept.rules.len(), 1);
    assert_eq!(effective.accept.rules[0].r#then, AcceptAction::Reject);
    assert!(effective.trace.len() >= 2);
    assert_eq!(
        serde_json::to_value(&effective.trace[..2]).unwrap(),
        serde_json::json!([
            {
                "field": "accept.rules[0]",
                "user_rule_index": 0,
                "app_bound": "app_bounds.allowed_accept_conditions",
                "effective_value": null
            },
            {
                "field": "accept.rules[1].then",
                "user_rule_index": 1,
                "app_bound": "app_bounds.accept_minimum_action",
                "effective_value": "reject"
            }
        ])
    );
    let entry = &effective.trace[1];
    assert_eq!(entry.field, "accept.rules[1].then");
    assert_eq!(entry.user_rule_index, Some(1));
    assert_eq!(entry.app_bound, "app_bounds.accept_minimum_action");
    assert_eq!(entry.effective_value, serde_json::json!("reject"));
}

#[test]
fn inputs_are_unchanged() {
    let mut policy = SocialPolicy::default();
    policy.accept.rules = vec![
        rule(AcceptCondition::IsFriend {}, AcceptAction::Accept),
        rule(AcceptCondition::KnownIdentity {}, AcceptAction::Ignore),
    ];
    policy.relay.scope = RelayScope::Groups {
        ids: vec!["home".into(), "work".into()],
    };
    let mut bounds = PolicyBounds {
        allowed_accept_conditions: vec![AcceptConditionKind::IsFriend],
        accept_minimum_action: AcceptAction::Pending,
        ..Default::default()
    };
    bounds.relay_scope.groups = GroupIdBounds::Only {
        ids: vec!["home".into()],
    };
    let original_policy = policy.clone();
    let original_bounds = bounds.clone();

    let result = effective_policy(&policy, &bounds).unwrap();

    assert_eq!(policy, original_policy);
    assert_eq!(bounds, original_bounds);
    assert_eq!(
        result.relay.scope,
        RelayScope::Groups {
            ids: vec!["home".into()]
        }
    );
    assert_eq!(result.accept.rules[0].r#then, AcceptAction::Pending);
    assert_eq!(result.accept.rules.len(), 1);
}

#[test]
fn tombstone_none_bound_is_indefinite() {
    let mut policy = SocialPolicy::default();
    policy.tombstones.retain_days = Some(30);
    policy.app_bounds.min_tombstone_retain_days = Some(90);
    let mut bounds = PolicyBounds {
        min_tombstone_retain_days: Some(60),
        ..Default::default()
    };
    let finite = effective_policy(&policy, &bounds).unwrap();
    assert_eq!(finite.tombstones.retain_days, Some(90));
    assert_eq!(
        finite
            .trace
            .iter()
            .find(|entry| entry.field == "tombstones.retain_days")
            .unwrap()
            .effective_value,
        serde_json::json!(90)
    );

    policy.app_bounds.min_tombstone_retain_days = None;
    let stored_none = effective_policy(&policy, &bounds).unwrap();
    assert_eq!(stored_none.tombstones.retain_days, None);
    assert_eq!(
        stored_none
            .trace
            .iter()
            .find(|entry| entry.field == "tombstones.retain_days")
            .unwrap()
            .effective_value,
        Value::Null
    );

    policy.app_bounds.min_tombstone_retain_days = Some(90);
    bounds.min_tombstone_retain_days = None;
    let argument_none = effective_policy(&policy, &bounds).unwrap();
    assert_eq!(argument_none.tombstones.retain_days, None);
    assert_eq!(
        argument_none
            .trace
            .iter()
            .find(|entry| entry.field == "tombstones.retain_days")
            .unwrap()
            .effective_value,
        Value::Null
    );

    policy.tombstones.retain_days = None;
    bounds.min_tombstone_retain_days = Some(60);
    let user_indefinite = effective_policy(&policy, &bounds).unwrap();
    assert_eq!(user_indefinite.tombstones.retain_days, None);
}
