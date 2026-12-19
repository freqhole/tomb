//! relay policy projection.

use super::*;

pub(super) fn apply_relay_rules(
    relay: &mut RelayPolicy,
    bounds: &PolicyBounds,
    trace: &mut PolicyTrace,
) -> Result<(), PolicyValidationError> {
    let user_default = relay.namespaces.default_rule;
    let user_namespace_rules = relay.namespaces.clone();
    for bound in &bounds.allowed_kinds.overrides {
        if relay
            .kinds
            .iter()
            .any(|entry| entry.namespace == bound.namespace && entry.kind == bound.kind)
        {
            continue;
        }
        let inherited_user_rule = bound
            .namespace
            .as_ref()
            .map(|namespace| {
                user_namespace_rules
                    .overrides
                    .get(namespace)
                    .copied()
                    .unwrap_or(user_namespace_rules.default_rule)
            })
            .unwrap_or(RelayKindRule::Drop);
        relay.kinds.push(RelayKindOverride {
            namespace: bound.namespace.clone(),
            kind: bound.kind.clone(),
            rule: inherited_user_rule,
        });
    }
    let mut namespace_default = stricter_rule(user_default, bounds.allowed_namespaces.default_rule);
    let mut namespace_keys: BTreeSet<String> = relay.namespaces.overrides.keys().cloned().collect();
    namespace_keys.extend(bounds.allowed_namespaces.overrides.keys().cloned());
    let mut effective_namespaces = BTreeMap::new();
    for namespace in namespace_keys {
        let user_rule = relay
            .namespaces
            .overrides
            .get(&namespace)
            .copied()
            .unwrap_or(user_default);
        let app_rule = bounds
            .allowed_namespaces
            .overrides
            .get(&namespace)
            .copied()
            .unwrap_or(bounds.allowed_namespaces.default_rule);
        let effective = stricter_rule(user_rule, app_rule);
        effective_namespaces.insert(namespace, effective);
    }

    for (index, entry) in relay.kinds.iter_mut().enumerate() {
        let app_rule = bounds
            .allowed_kinds
            .overrides
            .iter()
            .find(|bound| bound.namespace == entry.namespace && bound.kind == entry.kind)
            .map(|bound| bound.rule)
            .unwrap_or(bounds.allowed_kinds.default_rule);
        let (user_namespace_rule, app_namespace_rule) = entry
            .namespace
            .as_ref()
            .map(|namespace| {
                (
                    user_namespace_rules
                        .overrides
                        .get(namespace)
                        .copied()
                        .unwrap_or(user_namespace_rules.default_rule),
                    bounds
                        .allowed_namespaces
                        .overrides
                        .get(namespace)
                        .copied()
                        .unwrap_or(bounds.allowed_namespaces.default_rule),
                )
            })
            .unwrap_or((RelayKindRule::PassThrough, RelayKindRule::PassThrough));
        let namespace_passes = user_namespace_rule == RelayKindRule::PassThrough
            && app_namespace_rule == RelayKindRule::PassThrough;
        if entry.namespace.is_some()
            && bounds.allowed_kinds.default_rule == RelayKindRule::Drop
            && entry.rule == RelayKindRule::PassThrough
            && app_rule == RelayKindRule::PassThrough
            && namespace_passes
        {
            return Err(invalid(
                "relay.kinds",
                "an exact namespaced allow cannot be represented while the app kind default is drop",
            ));
        }
        let effective = if entry.rule == RelayKindRule::PassThrough
            && app_rule == RelayKindRule::PassThrough
            && namespace_passes
        {
            RelayKindRule::PassThrough
        } else {
            RelayKindRule::Drop
        };
        if effective != entry.rule {
            entry.rule = effective;
            let bound = if app_rule == RelayKindRule::Drop {
                "app_bounds.allowed_kinds"
            } else if app_namespace_rule == RelayKindRule::Drop {
                "app_bounds.allowed_namespaces"
            } else {
                continue;
            };
            trace_serialized(
                trace,
                format!("relay.kinds[{index}].rule"),
                None,
                bound,
                &RelayKindRule::Drop,
            )?;
        }
    }

    // a namespace allow could otherwise become an implicit allow for an unlisted kind.
    let mut kind_default_clamped_overrides = BTreeSet::new();
    let default_clamped_by_kind = bounds.allowed_kinds.default_rule == RelayKindRule::Drop
        && namespace_default == RelayKindRule::PassThrough;
    if default_clamped_by_kind {
        namespace_default = RelayKindRule::Drop;
    }
    if bounds.allowed_kinds.default_rule == RelayKindRule::Drop {
        for (namespace, effective) in &mut effective_namespaces {
            if *effective == RelayKindRule::PassThrough {
                *effective = RelayKindRule::Drop;
                kind_default_clamped_overrides.insert(namespace.clone());
            }
        }
    }

    if namespace_default != user_default {
        relay.namespaces.default_rule = namespace_default;
        trace_value(
            trace,
            "relay.namespaces.default",
            None,
            if default_clamped_by_kind {
                "app_bounds.allowed_kinds.default_rule"
            } else {
                "app_bounds.allowed_namespaces.default_rule"
            },
            serde_json::json!("drop"),
        );
    }
    for (namespace, effective) in &effective_namespaces {
        let user_rule = user_namespace_rules
            .overrides
            .get(namespace)
            .copied()
            .unwrap_or(user_default);
        if effective != &user_rule {
            trace_serialized(
                trace,
                format!("relay.namespaces.overrides.{namespace}"),
                None,
                if kind_default_clamped_overrides.contains(namespace) {
                    "app_bounds.allowed_kinds.default_rule"
                } else {
                    "app_bounds.allowed_namespaces"
                },
                effective,
            )?;
        }
    }
    relay.namespaces.overrides = effective_namespaces;
    Ok(())
}

pub(super) fn stricter_rule(user: RelayKindRule, app: RelayKindRule) -> RelayKindRule {
    if user == RelayKindRule::PassThrough && app == RelayKindRule::PassThrough {
        RelayKindRule::PassThrough
    } else {
        RelayKindRule::Drop
    }
}
