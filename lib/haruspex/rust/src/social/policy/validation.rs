//! validation of typed social policy records and bounds.

use super::*;

impl SocialPolicy {
    /// validates the versioned record and all policy-owned values.
    pub fn validate(&self) -> Result<(), PolicyValidationError> {
        if self.envelope.v != SOCIAL_POLICY_V {
            return Err(PolicyValidationError::UnsupportedVersion {
                found: self.envelope.v,
                maximum: SOCIAL_POLICY_V,
            });
        }
        checked_bag(&self.ext, "ext").map_err(|reason| invalid("ext", reason))?;
        checked_bag(&self.extra, "extra").map_err(|reason| invalid("extra", reason))?;
        if self.unknown_fields.was_dropped() {
            return Err(invalid(
                "unknown_fields",
                "was discarded because it exceeded the size or depth limit",
            ));
        }
        checked_bag(&self.unknown_fields, "unknown fields")
            .map_err(|reason| invalid("unknown_fields", reason))?;
        if self.envelope.id.is_empty() {
            return Err(invalid("id", "must not be empty"));
        }
        const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
        if self.envelope.rev > MAX_SAFE_INTEGER {
            return Err(invalid("rev", "must be a nonnegative safe integer"));
        }
        if !(0..=MAX_SAFE_INTEGER as i64).contains(&self.envelope.updated_at) {
            return Err(invalid("updated_at", "must be a nonnegative safe integer"));
        }
        if self
            .envelope
            .deleted_at
            .is_some_and(|value| !(0..=MAX_SAFE_INTEGER as i64).contains(&value))
        {
            return Err(invalid("deleted_at", "must be a nonnegative safe integer"));
        }
        if self.accept.rules.len() > MAX_ACCEPT_RULES {
            return Err(invalid(
                "accept.rules",
                format!("must contain at most {MAX_ACCEPT_RULES} rules"),
            ));
        }
        for (index, rule) in self.accept.rules.iter().enumerate() {
            let field = format!("accept.rules[{index}].when");
            match &rule.r#when {
                AcceptCondition::VouchedBy { source } if source.is_empty() => {
                    return Err(invalid(field, "source must not be empty"));
                }
                AcceptCondition::HasAccessElsewhere { service, .. } if service.is_empty() => {
                    return Err(invalid(field, "service must not be empty"));
                }
                _ => {}
            }
        }
        validate_profile(&self.profile)?;
        validate_relay(&self.relay)?;
        validate_bounds(&self.app_bounds)?;
        validate_limits(&self.limits)?;
        if self.apps.family_apps.iter().any(String::is_empty) {
            return Err(invalid(
                "apps.family_apps",
                "must not contain empty app names",
            ));
        }
        if self.tombstones.retain_days.is_some_and(|days| days == 0) {
            return Err(invalid(
                "tombstones.retain_days",
                "must be positive or null",
            ));
        }
        if self.knock.retry_after_hours == 0
            || self.knock.retry_after_hours > MAX_KNOCK_RETRY_AFTER_HOURS
        {
            return Err(invalid(
                "knock.retry_after_hours",
                format!("must be in 1..={MAX_KNOCK_RETRY_AFTER_HOURS}"),
            ));
        }
        if self.knock.expire_after_hours.is_some() {
            return Err(invalid(
                "knock.expire_after_hours",
                "must be null in policy version 1",
            ));
        }
        Ok(())
    }
}

pub(super) fn invalid(
    field: impl Into<String>,
    reason: impl Into<String>,
) -> PolicyValidationError {
    PolicyValidationError::InvalidField {
        field: field.into(),
        reason: reason.into(),
    }
}

fn validate_profile(policy: &ProfilePolicy) -> Result<(), PolicyValidationError> {
    for (index, rule) in policy.disclosure.iter().enumerate() {
        if matches!(&rule.audience, ProfileAudience::Group(id) if id.is_empty() || id == "*") {
            return Err(invalid(
                format!("profile.disclosure[{index}].audience"),
                "group id must not be empty or a wildcard",
            ));
        }
        if rule
            .fields
            .iter()
            .any(super::super::profile::profile::invalid_profile_field)
        {
            return Err(invalid(
                format!("profile.disclosure[{index}].fields"),
                "namespace identifier must not be empty",
            ));
        }
    }
    Ok(())
}

fn validate_relay(policy: &RelayPolicy) -> Result<(), PolicyValidationError> {
    if let RelayScope::Groups { ids } = &policy.scope {
        validate_group_ids("relay.scope.ids", ids)?;
        if ids.is_empty() {
            return Err(invalid("relay.scope.ids", "must not be empty"));
        }
    }
    if has_duplicates(&policy.carries)
        || policy
            .carries
            .iter()
            .any(super::super::profile::profile::invalid_profile_field)
    {
        return Err(invalid("relay.carries", "fields must be unique"));
    }
    if !(1..=MAX_RELAY_TTL_DAYS).contains(&policy.ttl_days) {
        return Err(invalid(
            "relay.ttl_days",
            format!("must be in 1..={MAX_RELAY_TTL_DAYS}"),
        ));
    }
    if !(1..=MAX_RELAY_TTL_DAYS).contains(&policy.outcome_retention_days) {
        return Err(invalid(
            "relay.outcome_retention_days",
            format!("must be in 1..={MAX_RELAY_TTL_DAYS}"),
        ));
    }
    validate_kind_overrides("relay.kinds", &policy.kinds)?;
    validate_namespace_rule("relay.namespaces", &policy.namespaces)?;
    if !(1..=MAX_ITEM_BYTES).contains(&policy.max_item_bytes) {
        return Err(invalid(
            "relay.max_item_bytes",
            format!("must be in 1..={MAX_ITEM_BYTES}"),
        ));
    }
    if !(1..=MAX_BATCH_BYTES).contains(&policy.max_batch_bytes) {
        return Err(invalid(
            "relay.max_batch_bytes",
            format!("must be in 1..={MAX_BATCH_BYTES}"),
        ));
    }
    Ok(())
}

fn validate_limits(limits: &AbuseLimits) -> Result<(), PolicyValidationError> {
    if limits.max_pending_per_peer != 1 {
        return Err(invalid(
            "limits.max_pending_per_peer",
            "must equal 1 in policy version 1",
        ));
    }
    if !(1..=MAX_REQUESTS_PER_PEER_PER_HOUR).contains(&limits.requests_per_peer_per_hour) {
        return Err(invalid(
            "limits.requests_per_peer_per_hour",
            format!("must be in 1..={MAX_REQUESTS_PER_PEER_PER_HOUR}"),
        ));
    }
    Ok(())
}

pub(super) fn validate_bounds(bounds: &PolicyBounds) -> Result<(), PolicyValidationError> {
    if has_duplicates(&bounds.allowed_request_modes)
        || has_duplicates(&bounds.allowed_relayed_requests)
        || has_duplicates(&bounds.allowed_gossip_invites)
        || has_duplicates(&bounds.allowed_share_audiences)
        || has_duplicates(&bounds.allowed_accept_conditions)
        || has_duplicates(&bounds.allowed_profile_fields)
        || has_duplicates(&bounds.allowed_knock_accept_from)
        || bounds
            .allowed_profile_fields
            .iter()
            .any(super::super::profile::profile::invalid_profile_field)
    {
        return Err(invalid("app_bounds", "invalid or duplicate allowed values"));
    }
    validate_relay_scope_bounds(&bounds.relay_scope, "relay_scope")?;
    validate_namespace_bounds(&bounds.allowed_namespaces, "allowed_namespaces")?;
    validate_kind_overrides("allowed_kinds.overrides", &bounds.allowed_kinds.overrides)?;
    for (field, value, max) in [
        ("max_item_bytes", bounds.max_item_bytes, MAX_ITEM_BYTES),
        ("max_batch_bytes", bounds.max_batch_bytes, MAX_BATCH_BYTES),
        ("max_ttl_days", bounds.max_ttl_days, MAX_RELAY_TTL_DAYS),
        (
            "max_outcome_retention_days",
            bounds.max_outcome_retention_days,
            MAX_RELAY_TTL_DAYS,
        ),
        (
            "max_requests_per_peer_per_hour",
            bounds.max_requests_per_peer_per_hour,
            MAX_REQUESTS_PER_PEER_PER_HOUR,
        ),
        (
            "max_knock_retry_after_hours",
            bounds.max_knock_retry_after_hours,
            MAX_KNOCK_RETRY_AFTER_HOURS,
        ),
    ] {
        if !(1..=max).contains(&value) {
            return Err(invalid(
                format!("app_bounds.{field}"),
                format!("must be in 1..={max}"),
            ));
        }
    }
    if bounds
        .min_tombstone_retain_days
        .is_some_and(|days| days == 0)
    {
        return Err(invalid(
            "app_bounds.min_tombstone_retain_days",
            "must be positive or null",
        ));
    }
    Ok(())
}

fn validate_relay_scope_bounds(
    bounds: &RelayScopeBounds,
    prefix: &str,
) -> Result<(), PolicyValidationError> {
    if let GroupIdBounds::Only { ids } = &bounds.groups {
        validate_group_ids(&format!("{prefix}.groups.ids"), ids)?;
    }
    Ok(())
}

fn validate_group_ids(field: &str, ids: &[String]) -> Result<(), PolicyValidationError> {
    if ids.iter().any(String::is_empty) {
        return Err(invalid(field, "group ids must not be empty"));
    }
    if has_duplicates(ids) {
        return Err(invalid(field, "group ids must be unique"));
    }
    Ok(())
}

fn validate_namespace_rule(
    field: &str,
    rule: &RelayNamespaceRule,
) -> Result<(), PolicyValidationError> {
    if rule.overrides.keys().any(String::is_empty) {
        return Err(invalid(
            format!("{field}.overrides"),
            "namespace identifiers must not be empty",
        ));
    }
    Ok(())
}

fn validate_namespace_bounds(
    bounds: &NamespaceBounds,
    field: &str,
) -> Result<(), PolicyValidationError> {
    if bounds.overrides.keys().any(String::is_empty) {
        return Err(invalid(
            format!("{field}.overrides"),
            "namespace identifiers must not be empty",
        ));
    }
    Ok(())
}

fn validate_kind_overrides(
    field: &str,
    overrides: &[RelayKindOverride],
) -> Result<(), PolicyValidationError> {
    let mut keys = BTreeSet::new();
    for (index, entry) in overrides.iter().enumerate() {
        if entry.kind.is_empty() {
            return Err(invalid(
                format!("{field}[{index}].kind"),
                "kind name must not be empty",
            ));
        }
        if entry.namespace.as_ref().is_some_and(String::is_empty) {
            return Err(invalid(
                format!("{field}[{index}].namespace"),
                "namespace identifier must not be empty",
            ));
        }
        if !keys.insert((entry.namespace.as_deref(), entry.kind.as_str())) {
            return Err(invalid(
                field,
                "kind overrides must be unique by exact namespace and kind",
            ));
        }
    }
    Ok(())
}

fn has_duplicates<T: PartialEq>(values: &[T]) -> bool {
    values
        .iter()
        .enumerate()
        .any(|(index, value)| values[..index].contains(value))
}
