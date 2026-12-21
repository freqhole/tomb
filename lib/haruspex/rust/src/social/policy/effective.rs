//! effective policy projection over trusted application bounds.

use super::*;

/// applies user policy and trusted app bounds without mutating either input.
pub fn effective_policy(
    user: &SocialPolicy,
    bounds: &PolicyBounds,
) -> Result<EffectiveSocialPolicy, PolicyValidationError> {
    user.validate()?;
    validate_bounds(bounds)?;
    let bounds = intersect_bounds(&user.app_bounds, bounds);
    let mut trace = Vec::new();

    let request_mode = if bounds.allowed_request_modes.contains(&user.request_mode) {
        user.request_mode
    } else {
        trace_value(
            &mut trace,
            "request_mode",
            None,
            "app_bounds.allowed_request_modes",
            serde_json::json!("nobody"),
        );
        RequestMode::Nobody
    };

    let mut accept = user.accept.clone();
    let mut rules = Vec::with_capacity(accept.rules.len());
    for (index, rule) in user.accept.rules.iter().enumerate() {
        let kind = AcceptConditionKind::of(&rule.r#when);
        if !bounds.allowed_accept_conditions.contains(&kind) {
            trace_value(
                &mut trace,
                format!("accept.rules[{index}]"),
                Some(index as u32),
                "app_bounds.allowed_accept_conditions",
                Value::Null,
            );
            continue;
        }
        let mut effective_rule = rule.clone();
        if action_rank(effective_rule.r#then) < action_rank(bounds.accept_minimum_action) {
            effective_rule.r#then = bounds.accept_minimum_action;
            trace_serialized(
                &mut trace,
                format!("accept.rules[{index}].then"),
                Some(index as u32),
                "app_bounds.accept_minimum_action",
                &effective_rule.r#then,
            )?;
        }
        rules.push(effective_rule);
    }
    accept.rules = rules;
    if !bounds
        .allowed_relayed_requests
        .contains(&accept.relayed_requests)
    {
        accept.relayed_requests = IndirectRequestMode::Drop;
        trace_value(
            &mut trace,
            "accept.relayed_requests",
            None,
            "app_bounds.allowed_relayed_requests",
            serde_json::json!("drop"),
        );
    }
    if !bounds
        .allowed_gossip_invites
        .contains(&accept.gossip_invites)
    {
        accept.gossip_invites = IndirectRequestMode::Drop;
        trace_value(
            &mut trace,
            "accept.gossip_invites",
            None,
            "app_bounds.allowed_gossip_invites",
            serde_json::json!("drop"),
        );
    }
    if !bounds.allowed_share_audiences.contains(&accept.shares_from) {
        accept.shares_from = ShareAudience::Nobody;
        trace_value(
            &mut trace,
            "accept.shares_from",
            None,
            "app_bounds.allowed_share_audiences",
            serde_json::json!("nobody"),
        );
    }

    let mut profile = user.profile.clone();
    for (index, rule) in profile.disclosure.iter_mut().enumerate() {
        let filtered: Vec<_> = rule
            .fields
            .iter()
            .cloned()
            .filter(|field| {
                bounds.allowed_profile_fields.iter().any(|candidate| {
                    super::super::profile::profile::equivalent_field(field, candidate)
                })
            })
            .collect();
        if filtered != rule.fields {
            rule.fields = filtered;
            trace_serialized(
                &mut trace,
                format!("profile.disclosure[{index}].fields"),
                None,
                "app_bounds.allowed_profile_fields",
                &rule.fields,
            )?;
        }
    }
    let relay_disclosure_fields = evaluate_profile_disclosure(
        Some(&profile),
        Some(&ProfileAudienceFacts {
            audiences: vec![ProfileAudience::Relay],
            groups: Vec::new(),
        }),
        Some(&bounds.allowed_profile_fields),
    )
    .map(|disclosure| disclosure.fields)
    .unwrap_or_default();
    let mut relay = user.relay.clone();

    relay.scope = effective_scope(&user.relay.scope, &bounds.relay_scope, &mut trace);
    let app_bounded_carries: Vec<_> = relay
        .carries
        .iter()
        .cloned()
        .filter(|field| {
            bounds
                .allowed_profile_fields
                .iter()
                .any(|candidate| super::super::profile::profile::equivalent_field(field, candidate))
        })
        .collect();
    let carries: Vec<_> = app_bounded_carries
        .iter()
        .cloned()
        .filter(|field| {
            relay_disclosure_fields
                .iter()
                .any(|candidate| super::super::profile::profile::equivalent_field(field, candidate))
        })
        .collect();
    if carries != relay.carries {
        relay.carries = carries;
        if app_bounded_carries.len() != user.relay.carries.len() {
            trace_serialized(
                &mut trace,
                "relay.carries",
                None,
                "app_bounds.allowed_profile_fields",
                &relay.carries,
            )?;
        }
    }
    relay.ttl_days = bounded_maximum(
        relay.ttl_days,
        bounds.max_ttl_days,
        &mut trace,
        "relay.ttl_days",
        "app_bounds.max_ttl_days",
    );
    relay.outcome_retention_days = bounded_maximum(
        relay.outcome_retention_days,
        bounds.max_outcome_retention_days,
        &mut trace,
        "relay.outcome_retention_days",
        "app_bounds.max_outcome_retention_days",
    );
    apply_relay_rules(&mut relay, &bounds, &mut trace)?;
    relay.max_item_bytes = bounded_maximum(
        relay.max_item_bytes,
        bounds.max_item_bytes,
        &mut trace,
        "relay.max_item_bytes",
        "app_bounds.max_item_bytes",
    );
    relay.max_batch_bytes = bounded_maximum(
        relay.max_batch_bytes,
        bounds.max_batch_bytes,
        &mut trace,
        "relay.max_batch_bytes",
        "app_bounds.max_batch_bytes",
    );

    let mut limits = user.limits.clone();
    limits.requests_per_peer_per_hour = bounded_maximum(
        limits.requests_per_peer_per_hour,
        bounds.max_requests_per_peer_per_hour,
        &mut trace,
        "limits.requests_per_peer_per_hour",
        "app_bounds.max_requests_per_peer_per_hour",
    );
    let mut tombstones = user.tombstones.clone();
    if let Some(user_days) = tombstones.retain_days {
        match bounds.min_tombstone_retain_days {
            None => {
                tombstones.retain_days = None;
                trace_value(
                    &mut trace,
                    "tombstones.retain_days",
                    None,
                    "app_bounds.min_tombstone_retain_days",
                    Value::Null,
                );
            }
            Some(minimum) if user_days < minimum => {
                tombstones.retain_days = Some(minimum);
                trace_value(
                    &mut trace,
                    "tombstones.retain_days",
                    None,
                    "app_bounds.min_tombstone_retain_days",
                    serde_json::json!(minimum),
                );
            }
            Some(_) => {}
        }
    }
    let mut knock = user.knock.clone();
    if !bounds
        .allowed_knock_accept_from
        .contains(&knock.accept_from)
    {
        knock.accept_from = KnockAcceptance::Friends;
        trace_value(
            &mut trace,
            "knock.accept_from",
            None,
            "app_bounds.allowed_knock_accept_from",
            serde_json::json!("friends"),
        );
    }
    knock.retry_after_hours = bounded_maximum(
        knock.retry_after_hours,
        bounds.max_knock_retry_after_hours,
        &mut trace,
        "knock.retry_after_hours",
        "app_bounds.max_knock_retry_after_hours",
    );
    let profile_rules = user.profile_rules.intersect(&bounds.profile_rules);
    if profile_rules != user.profile_rules {
        trace_serialized(
            &mut trace,
            "profile_rules",
            None,
            "app_bounds.profile_rules",
            &profile_rules,
        )?;
    }
    Ok(EffectiveSocialPolicy {
        request_mode,
        accept,
        profile,
        profile_rules,
        relay,
        limits,
        blocked: user.blocked,
        tombstones,
        knock,
        apps: user.apps.clone(),
        trace,
    })
}
