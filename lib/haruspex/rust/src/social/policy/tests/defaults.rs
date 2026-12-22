use super::*;

#[test]
fn default_envelope() {
    let policy = SocialPolicy::default();
    assert_eq!(
        (
            policy.envelope.id.as_str(),
            policy.envelope.rev,
            policy.envelope.updated_at,
            policy.envelope.deleted_at,
            policy.envelope.v,
        ),
        ("social-policy", 1, 0, None, SOCIAL_POLICY_V)
    );
    assert!(policy.ext.namespaces().next().is_none());
    assert!(policy.extra.iter().next().is_none());
    let wire = serde_json::to_value(&policy).unwrap();
    assert_eq!(wire["ext"], serde_json::json!({}));
    assert_eq!(wire["extra"], serde_json::json!({}));
    assert!(policy.validate().is_ok());
}

#[test]
fn default_rules() {
    let accept = SocialPolicy::default().accept;
    let rules = accept.rules;
    assert_eq!(rules, default_accept_rules());
    assert_eq!(rules.len(), 2);
    assert_eq!(rules[0].r#then, AcceptAction::Accept);
    assert_eq!(rules[1].r#then, AcceptAction::Accept);
    assert!(matches!(rules[0].r#when, AcceptCondition::IsFriend {}));
    assert!(matches!(
        rules[1].r#when,
        AcceptCondition::HasOutboundRequest {}
    ));
    assert_eq!(accept.digests_from, DigestSource::Friends);
    assert_eq!(accept.relayed_requests, IndirectRequestMode::SameAsDirect);
    assert_eq!(accept.gossip_invites, IndirectRequestMode::SameAsDirect);
    assert_eq!(accept.shares_from, ShareAudience::Friends);
    assert_eq!(
        serde_json::to_value(RelayScope::Friends).unwrap(),
        serde_json::json!("friends")
    );
    assert_eq!(
        serde_json::to_value(RelayScope::Groups {
            ids: vec!["home".into()]
        })
        .unwrap(),
        serde_json::json!({"groups":["home"]})
    );
}

#[test]
fn default_disclosure() {
    let disclosure = SocialPolicy::default().profile.disclosure;
    assert_eq!(
        disclosure
            .iter()
            .map(|rule| rule.audience.clone())
            .collect::<Vec<_>>(),
        vec![
            ProfileAudience::Requester,
            ProfileAudience::AnyGroup,
            ProfileAudience::Friend,
            ProfileAudience::Relay,
            ProfileAudience::Stranger,
        ]
    );
    let all_fields = vec![
        ProfileField::Name,
        ProfileField::Avatar,
        ProfileField::Bio,
        ProfileField::Accent,
        ProfileField::Apps,
        ProfileField::Ext(
            crate::social::profile::fields::PROFILE_PRESENTATION_NAMESPACE.to_owned(),
        ),
    ];
    assert_eq!(disclosure[0].fields, all_fields);
    assert_eq!(disclosure[1].fields, all_fields);
    assert_eq!(disclosure[2].fields, all_fields);
    assert_eq!(disclosure[3].fields, all_fields);
    assert!(disclosure[4].fields.is_empty());
    assert_eq!(
        serde_json::to_value(&disclosure[1].audience).unwrap(),
        serde_json::json!("group:*")
    );
}

#[test]
fn default_limits() {
    let policy = SocialPolicy::default();
    assert_eq!(
        policy.limits,
        AbuseLimits {
            max_pending_per_peer: 1,
            requests_per_peer_per_hour: 5,
        }
    );
    assert_eq!(policy.relay.ttl_days, 60);
    assert_eq!(policy.relay.outcome_retention_days, 60);
    assert_eq!(policy.relay.max_item_bytes, 65_536);
    assert_eq!(policy.relay.max_batch_bytes, 262_144);
    assert_eq!(policy.tombstones.retain_days, None);
    assert_eq!(policy.knock.accept_from, KnockAcceptance::Anyone);
    assert_eq!(policy.knock.retry_after_hours, 24);
    assert_eq!(policy.knock.expire_after_hours, None);
    assert_eq!(policy.blocked.mode, BlockedMode::DropAndWithdraw);
    assert_eq!(
        policy.relay.kinds,
        vec![
            kind(None, "friend-request", RelayKindRule::PassThrough),
            kind(None, "friend-outcome", RelayKindRule::PassThrough),
        ]
    );
    assert_eq!(
        policy.relay.namespaces,
        RelayNamespaceRule {
            default_rule: RelayKindRule::PassThrough,
            overrides: BTreeMap::new(),
        }
    );
}

#[test]
fn default_bound_denies_unknown_namespace() {
    let bounds = PolicyBounds::default();
    assert_eq!(
        bounds.allowed_request_modes,
        vec![RequestMode::Everyone, RequestMode::Nobody]
    );
    assert_eq!(
        bounds.allowed_relayed_requests,
        vec![IndirectRequestMode::SameAsDirect, IndirectRequestMode::Drop]
    );
    assert_eq!(
        bounds.allowed_gossip_invites,
        vec![IndirectRequestMode::SameAsDirect, IndirectRequestMode::Drop]
    );
    assert_eq!(
        bounds.allowed_share_audiences,
        vec![
            ShareAudience::Friends,
            ShareAudience::Groups,
            ShareAudience::Nobody
        ]
    );
    assert_eq!(bounds.accept_minimum_action, AcceptAction::Accept);
    assert_eq!(
        bounds.allowed_accept_conditions,
        vec![
            AcceptConditionKind::IsFriend,
            AcceptConditionKind::HasOutboundRequest,
            AcceptConditionKind::FriendStatusIs,
            AcceptConditionKind::VouchedBy,
            AcceptConditionKind::KnownIdentity,
            AcceptConditionKind::HasAccessElsewhere,
            AcceptConditionKind::RelayedBy,
            AcceptConditionKind::ValidInviteCode,
        ]
    );
    assert_eq!(
        bounds.allowed_profile_fields,
        vec![
            ProfileField::Name,
            ProfileField::Avatar,
            ProfileField::Bio,
            ProfileField::Accent,
            ProfileField::Apps,
            ProfileField::Ext(
                crate::social::profile::fields::PROFILE_PRESENTATION_NAMESPACE.to_owned()
            ),
        ]
    );
    assert!(bounds.relay_scope.friends);
    assert_eq!(bounds.relay_scope.groups, GroupIdBounds::Any);
    assert_eq!(bounds.allowed_namespaces.default_rule, RelayKindRule::Drop);
    assert_eq!(bounds.allowed_namespaces.overrides.len(), 0);
    assert_eq!(bounds.allowed_kinds.default_rule, RelayKindRule::Drop);
    assert_eq!(
        bounds.allowed_kinds.overrides,
        vec![
            kind(None, "friend-request", RelayKindRule::PassThrough),
            kind(None, "friend-outcome", RelayKindRule::PassThrough),
        ]
    );
    assert_eq!(bounds.max_item_bytes, 65_536);
    assert_eq!(bounds.max_batch_bytes, 262_144);
    assert_eq!(bounds.max_ttl_days, 60);
    assert_eq!(bounds.max_outcome_retention_days, 60);
    assert_eq!(bounds.max_requests_per_peer_per_hour, 5);
    assert_eq!(bounds.min_tombstone_retain_days, None);
    assert_eq!(
        bounds.allowed_knock_accept_from,
        vec![KnockAcceptance::Friends]
    );
    assert_eq!(bounds.max_knock_retry_after_hours, 720);

    let mut policy = SocialPolicy::default();
    policy.relay.kinds.push(kind(
        Some("extension"),
        "unknown-kind",
        RelayKindRule::PassThrough,
    ));
    let effective = effective_policy(&policy, &bounds).unwrap();
    assert_eq!(
        effective.relay.kinds[2].rule,
        RelayKindRule::Drop,
        "the default app bound must deny unlisted namespaces and kinds"
    );
    assert!(effective.relay.kinds.iter().all(|entry| {
        entry.namespace.as_deref() != Some("extension") || entry.kind != "unlisted"
    }));
    assert_eq!(effective.relay.namespaces.default_rule, RelayKindRule::Drop);

    policy.request_mode = RequestMode::Everyone;
    policy.app_bounds.allowed_request_modes = vec![RequestMode::Nobody];
    assert_eq!(
        effective_policy(&policy, &bounds).unwrap().request_mode,
        RequestMode::Nobody,
        "stored app bounds are intersected with the trusted argument"
    );
}

#[test]
fn partial_policy_defaults() {
    let policy: SocialPolicy = serde_json::from_value(serde_json::json!({
        "request_mode": "nobody",
        "accept": {"shares_from": "nobody"},
        "extra": {"named": "explicit"},
        "note": {"retained": true}
    }))
    .unwrap();
    assert_eq!(policy.envelope, super::default_envelope_value());
    assert_eq!(policy.request_mode, RequestMode::Nobody);
    assert_eq!(policy.accept.shares_from, ShareAudience::Nobody);
    assert_eq!(policy.accept.rules, default_accept_rules());
    assert_eq!(policy.profile, default_profile_policy());
    assert_eq!(policy.knock, KnockSettings::default());
    assert_eq!(policy.app_bounds, PolicyBounds::default());
    let omitted_bounds: PolicyBounds = serde_json::from_value(serde_json::json!({})).unwrap();
    assert!(omitted_bounds.allowed_request_modes.is_empty());
    assert!(omitted_bounds.allowed_accept_conditions.is_empty());
    assert!(!omitted_bounds.relay_scope.friends);
    assert_eq!(
        omitted_bounds.relay_scope.groups,
        GroupIdBounds::Only { ids: vec![] }
    );
    assert_eq!(
        omitted_bounds.allowed_namespaces.default_rule,
        RelayKindRule::Drop
    );
    assert_eq!(
        omitted_bounds.allowed_kinds.default_rule,
        RelayKindRule::Drop
    );
    assert_eq!(omitted_bounds.max_item_bytes, 1);
    assert_eq!(
        policy.extra.get("named"),
        Some(&serde_json::json!("explicit"))
    );
    assert_eq!(
        policy.unknown_fields().get("note"),
        Some(&serde_json::json!({"retained": true}))
    );
    assert!(policy.validate().is_ok());
}

#[test]
fn record_bags_round_trip_as_separate_objects() {
    let mut policy = SocialPolicy::default();
    policy.ext.set("namespace", serde_json::json!({"value": 1}));
    policy.extra.insert("explicit", serde_json::json!("extra"));

    let mut wire = serde_json::to_value(&policy).unwrap();
    assert_eq!(wire["ext"], serde_json::json!({"namespace": {"value": 1}}));
    assert_eq!(wire["extra"], serde_json::json!({"explicit": "extra"}));
    assert!(wire.get("explicit").is_none());

    wire["future_top_level"] = serde_json::json!({"kept": true});
    let decoded: SocialPolicy = serde_json::from_value(wire.clone()).unwrap();
    assert_eq!(
        decoded.unknown_fields().get("future_top_level"),
        Some(&serde_json::json!({"kept": true}))
    );
    assert_eq!(
        serde_json::to_value(decoded).unwrap(),
        wire,
        "explicit ext/extra objects and unknown top-level fields round-trip independently"
    );
}

#[test]
fn oversized_unknown_top_level_fields_are_dropped_and_block_rewrite() {
    let mut wire = serde_json::to_value(SocialPolicy::default()).unwrap();
    wire["future_top_level"] = serde_json::json!({
        "payload": "x".repeat(MAX_EXTRA_BYTES)
    });
    let decoded: SocialPolicy = serde_json::from_value(wire).unwrap();
    assert!(decoded.unknown_fields().is_empty());
    assert!(decoded.unknown_fields().was_dropped());
    assert!(matches!(
        decoded.validate(),
        Err(PolicyValidationError::InvalidField { field, .. }) if field == "unknown_fields"
    ));
    assert!(matches!(
        effective_policy(&decoded, &PolicyBounds::default()),
        Err(PolicyValidationError::InvalidField { field, .. }) if field == "unknown_fields"
    ));
    assert!(serde_json::to_value(decoded).is_err());
}

#[test]
fn oversized_explicit_record_bags_are_rejected_on_decode() {
    let large_bag = serde_json::json!({
        "payload": "x".repeat(MAX_EXTRA_BYTES)
    });
    for field in ["ext", "extra"] {
        let mut wire = serde_json::to_value(SocialPolicy::default()).unwrap();
        wire[field] = large_bag.clone();
        assert!(
            serde_json::from_value::<SocialPolicy>(wire).is_err(),
            "{field} must not be silently discarded"
        );
    }
}

#[test]
fn record_bag_writes_enforce_existing_size_and_depth_limits() {
    fn nested(count: usize) -> Value {
        (0..count).fold(serde_json::json!("x"), |value, _| {
            serde_json::json!([value])
        })
    }

    let mut policy = SocialPolicy::default();
    policy.ext.set("deep", nested(MAX_EXTRA_DEPTH - 1));
    assert!(serde_json::to_value(&policy).is_ok());
    policy.ext.set("deep", nested(MAX_EXTRA_DEPTH));
    assert!(serde_json::to_value(&policy).is_err());
    assert!(policy.validate().is_err());

    policy.ext = Ext::default();
    policy
        .ext
        .set("large", serde_json::json!("x".repeat(MAX_EXTRA_BYTES)));
    assert!(serde_json::to_value(&policy).is_err());
    assert!(policy.validate().is_err());

    policy.ext = Ext::default();
    policy
        .extra
        .insert("large", serde_json::json!("x".repeat(MAX_EXTRA_BYTES)));
    assert!(serde_json::to_value(&policy).is_err());
    assert!(policy.validate().is_err());

    policy.extra = Extra::default();
    policy
        .unknown_fields
        .insert("large", serde_json::json!("x".repeat(MAX_EXTRA_BYTES)));
    assert!(serde_json::to_value(&policy).is_err());
    assert!(policy.validate().is_err());
}

#[test]
fn reject_invalid_numbers() {
    let mut policy = SocialPolicy::default();
    for value in [65_536, 65_537] {
        policy.relay.max_item_bytes = value;
        assert_eq!(policy.validate().is_ok(), value == 65_536);
    }
    policy.relay.max_item_bytes = 65_536;
    for value in [262_144, 262_145] {
        policy.relay.max_batch_bytes = value;
        assert_eq!(policy.validate().is_ok(), value == 262_144);
    }
    policy.relay.max_batch_bytes = 262_144;
    for value in [1, 60, 0, 61] {
        policy.relay.ttl_days = value;
        assert_eq!(policy.validate().is_ok(), value == 1 || value == 60);
    }
    policy.relay.ttl_days = 60;
    for value in [1, 720, 0, 721] {
        policy.knock.retry_after_hours = value;
        assert_eq!(policy.validate().is_ok(), value == 1 || value == 720);
    }
    policy.knock.retry_after_hours = 24;
    for value in [1, 5, 0, 6] {
        policy.limits.requests_per_peer_per_hour = value;
        assert_eq!(policy.validate().is_ok(), (1..=5).contains(&value));
    }
    policy.limits.requests_per_peer_per_hour = 5;
    policy.limits.max_pending_per_peer = 2;
    assert!(policy.validate().is_err());
    policy.limits.max_pending_per_peer = 1;
    policy.tombstones.retain_days = None;
    assert!(policy.validate().is_ok());

    policy.envelope.v = SOCIAL_POLICY_V + 1;
    assert_eq!(
        policy.validate(),
        Err(PolicyValidationError::UnsupportedVersion {
            found: SOCIAL_POLICY_V + 1,
            maximum: SOCIAL_POLICY_V,
        })
    );
    policy.envelope.v = SOCIAL_POLICY_V;
    policy.envelope.rev = 9_007_199_254_740_992;
    assert!(policy.validate().is_err());
}

#[test]
fn reject_invalid_rules() {
    let mut policy = SocialPolicy::default();
    policy.accept.rules =
        vec![rule(AcceptCondition::IsFriend {}, AcceptAction::Accept); MAX_ACCEPT_RULES];
    assert!(policy.validate().is_ok());
    policy
        .accept
        .rules
        .push(rule(AcceptCondition::IsFriend {}, AcceptAction::Accept));
    assert!(policy.validate().is_err());

    policy.accept.rules = vec![rule(
        AcceptCondition::VouchedBy {
            source: String::new(),
        },
        AcceptAction::Accept,
    )];
    assert!(policy.validate().is_err());
    policy.accept.rules = vec![rule(
        AcceptCondition::HasAccessElsewhere {
            service: String::new(),
            min_role: Role::Member,
        },
        AcceptAction::Accept,
    )];
    assert!(policy.validate().is_err());

    policy.accept.rules = default_accept_rules().into();
    policy.relay.scope = RelayScope::Groups {
        ids: vec![String::new()],
    };
    assert!(policy.validate().is_err());
    policy.relay.scope = RelayScope::Groups { ids: vec![] };
    assert!(policy.validate().is_err());
}

#[test]
fn reject_duplicate_overrides() {
    let mut policy = SocialPolicy::default();
    policy.relay.kinds = vec![
        kind(None, "friend-request", RelayKindRule::PassThrough),
        kind(None, "friend-request", RelayKindRule::Drop),
    ];
    assert!(policy.validate().is_err());

    let mut bounds = PolicyBounds::default();
    bounds.allowed_kinds.overrides = policy.relay.kinds.clone();
    assert!(validate_bounds(&bounds).is_err());
}

#[test]
fn reject_unknown_authorization() {
    assert!(serde_json::from_value::<AcceptRule>(serde_json::json!({
        "when": {"type": "future_authorization"},
        "then": "accept"
    }))
    .is_err());
    assert!(serde_json::from_value::<AcceptRule>(serde_json::json!({
        "when": {"type": "is_friend"},
        "then": "authorize"
    }))
    .is_err());
    let policy = SocialPolicy {
        request_mode: RequestMode::Nobody,
        ..Default::default()
    };
    assert_eq!(
        effective_policy(&policy, &PolicyBounds::default())
            .unwrap()
            .request_mode,
        RequestMode::Nobody
    );
}

#[test]
fn shared_profile_alias_projection_cases() {
    #[derive(Deserialize)]
    struct Case {
        name: String,
        user: ProfileField,
        stored: ProfileField,
        external: ProfileField,
        allowed: bool,
    }
    let cases: Vec<Case> = serde_json::from_str(include_str!(
        "../../../../fixtures/social/policy/disclosure-projection.json"
    ))
    .unwrap();
    for case in cases {
        let mut policy = SocialPolicy::default();
        policy.profile.disclosure = vec![crate::social::ProfileDisclosureRule {
            audience: ProfileAudience::Relay,
            fields: vec![case.user.clone()],
        }];
        policy.relay.carries = vec![case.user.clone()];
        policy.app_bounds.allowed_profile_fields = vec![case.stored];
        let mut external = PolicyBounds::default();
        external.allowed_profile_fields = vec![case.external];
        let effective = effective_policy(&policy, &external).unwrap();
        let expected = if case.allowed {
            vec![case.user]
        } else {
            vec![]
        };
        assert_eq!(
            effective.profile.disclosure[0].fields, expected,
            "{}",
            case.name
        );
        assert_eq!(effective.relay.carries, expected, "{}", case.name);
    }
}
