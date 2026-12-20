//! intersection of stored and caller-supplied policy bounds.

use super::*;

pub(super) fn intersect_bounds(left: &PolicyBounds, right: &PolicyBounds) -> PolicyBounds {
    let scopes_groups = match (&left.relay_scope.groups, &right.relay_scope.groups) {
        (GroupIdBounds::Any, GroupIdBounds::Any) => GroupIdBounds::Any,
        (GroupIdBounds::Any, GroupIdBounds::Only { ids })
        | (GroupIdBounds::Only { ids }, GroupIdBounds::Any) => {
            GroupIdBounds::Only { ids: ids.clone() }
        }
        (GroupIdBounds::Only { ids: a }, GroupIdBounds::Only { ids: b }) => GroupIdBounds::Only {
            ids: a.iter().filter(|id| b.contains(id)).cloned().collect(),
        },
    };
    let mut namespace_overrides = BTreeMap::new();
    let mut namespace_keys: BTreeSet<String> =
        left.allowed_namespaces.overrides.keys().cloned().collect();
    namespace_keys.extend(right.allowed_namespaces.overrides.keys().cloned());
    for key in namespace_keys {
        let a = left
            .allowed_namespaces
            .overrides
            .get(&key)
            .copied()
            .unwrap_or(left.allowed_namespaces.default_rule);
        let b = right
            .allowed_namespaces
            .overrides
            .get(&key)
            .copied()
            .unwrap_or(right.allowed_namespaces.default_rule);
        namespace_overrides.insert(key, stricter_rule(a, b));
    }
    let mut kind_overrides = Vec::new();
    let mut kind_keys: Vec<(Option<String>, String)> = left
        .allowed_kinds
        .overrides
        .iter()
        .chain(right.allowed_kinds.overrides.iter())
        .map(|entry| (entry.namespace.clone(), entry.kind.clone()))
        .collect();
    kind_keys.sort();
    kind_keys.dedup();
    for (namespace, kind) in kind_keys {
        let a = left
            .allowed_kinds
            .overrides
            .iter()
            .find(|entry| entry.namespace == namespace && entry.kind == kind)
            .map(|entry| entry.rule)
            .unwrap_or(left.allowed_kinds.default_rule);
        let b = right
            .allowed_kinds
            .overrides
            .iter()
            .find(|entry| entry.namespace == namespace && entry.kind == kind)
            .map(|entry| entry.rule)
            .unwrap_or(right.allowed_kinds.default_rule);
        kind_overrides.push(RelayKindOverride {
            namespace,
            kind,
            rule: stricter_rule(a, b),
        });
    }
    PolicyBounds {
        allowed_request_modes: intersect_values(
            &left.allowed_request_modes,
            &right.allowed_request_modes,
        ),
        allowed_relayed_requests: intersect_values(
            &left.allowed_relayed_requests,
            &right.allowed_relayed_requests,
        ),
        allowed_gossip_invites: intersect_values(
            &left.allowed_gossip_invites,
            &right.allowed_gossip_invites,
        ),
        allowed_share_audiences: intersect_values(
            &left.allowed_share_audiences,
            &right.allowed_share_audiences,
        ),
        accept_minimum_action: if action_rank(left.accept_minimum_action)
            >= action_rank(right.accept_minimum_action)
        {
            left.accept_minimum_action
        } else {
            right.accept_minimum_action
        },
        allowed_accept_conditions: intersect_values(
            &left.allowed_accept_conditions,
            &right.allowed_accept_conditions,
        ),
        allowed_profile_fields: left
            .allowed_profile_fields
            .iter()
            .filter(|field| {
                right
                    .allowed_profile_fields
                    .iter()
                    .any(|candidate| super::super::profile::equivalent_field(field, candidate))
            })
            .cloned()
            .collect(),
        profile_rules: left.profile_rules.intersect(&right.profile_rules),
        relay_scope: RelayScopeBounds {
            friends: left.relay_scope.friends && right.relay_scope.friends,
            groups: scopes_groups,
        },
        allowed_namespaces: NamespaceBounds {
            default_rule: stricter_rule(
                left.allowed_namespaces.default_rule,
                right.allowed_namespaces.default_rule,
            ),
            overrides: namespace_overrides,
        },
        allowed_kinds: KindBounds {
            default_rule: stricter_rule(
                left.allowed_kinds.default_rule,
                right.allowed_kinds.default_rule,
            ),
            overrides: kind_overrides,
        },
        max_item_bytes: left.max_item_bytes.min(right.max_item_bytes),
        max_batch_bytes: left.max_batch_bytes.min(right.max_batch_bytes),
        max_ttl_days: left.max_ttl_days.min(right.max_ttl_days),
        max_outcome_retention_days: left
            .max_outcome_retention_days
            .min(right.max_outcome_retention_days),
        max_requests_per_peer_per_hour: left
            .max_requests_per_peer_per_hour
            .min(right.max_requests_per_peer_per_hour),
        min_tombstone_retain_days: match (
            left.min_tombstone_retain_days,
            right.min_tombstone_retain_days,
        ) {
            (Some(a), Some(b)) => Some(a.max(b)),
            _ => None,
        },
        allowed_knock_accept_from: intersect_values(
            &left.allowed_knock_accept_from,
            &right.allowed_knock_accept_from,
        ),
        max_knock_retry_after_hours: left
            .max_knock_retry_after_hours
            .min(right.max_knock_retry_after_hours),
    }
}

fn intersect_values<T: PartialEq + Clone>(left: &[T], right: &[T]) -> Vec<T> {
    left.iter()
        .filter(|value| right.contains(value))
        .cloned()
        .collect()
}
