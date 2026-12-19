//! pure app authorization over datasets and ext namespaces.

use serde::{Deserialize, Serialize};

use super::{AppGrantBody, Caller, Scope, Verb};
use crate::record::ExtRegistry;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
#[non_exhaustive]
pub struct AuthorizationPolicy {
    pub family_apps: Vec<String>,
}

impl AuthorizationPolicy {
    pub fn new(family_apps: Vec<String>) -> Self {
        Self { family_apps }
    }
}

impl Default for AuthorizationPolicy {
    fn default() -> Self {
        Self::new(Vec::new())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum AuthorizationDecision {
    Allow,
    Deny,
    NeedsPrompt,
}

const MAX_SAFE_TIMESTAMP: i64 = 9_007_199_254_740_991;

fn valid_timestamp(value: i64) -> bool {
    (0..=MAX_SAFE_TIMESTAMP).contains(&value)
}

fn valid_scope(scope: &Scope) -> bool {
    match scope {
        Scope::Dataset { name } => matches!(
            name.as_str(),
            "profile" | "friends" | "contacts" | "groups" | "inbox" | "policy"
        ),
        Scope::ExtNamespace { namespace } => !namespace.is_empty(),
    }
}

fn valid_grant(grant: &AppGrantBody) -> bool {
    !grant.app.is_empty()
        && valid_timestamp(grant.granted_at)
        && grant.expires_at.map_or(true, |expiry| {
            valid_timestamp(expiry) && expiry > grant.granted_at
        })
        && grant.scopes.iter().all(|entry| valid_scope(&entry.scope))
}

fn grant_matches(grant: &AppGrantBody, caller: &Caller, scope: &Scope, verb: Verb) -> bool {
    grant.app == caller.app
        && grant
            .scopes
            .iter()
            .any(|granted| granted.scope == *scope && granted.verb == verb)
}

pub fn authorize(
    policy: &AuthorizationPolicy,
    grants: &[AppGrantBody],
    registry: &ExtRegistry,
    caller: &Caller,
    scope: &Scope,
    verb: Verb,
    now: i64,
) -> AuthorizationDecision {
    if caller.app.is_empty()
        || !valid_timestamp(now)
        || !valid_scope(scope)
        || grants.iter().any(|grant| !valid_grant(grant))
        || policy.family_apps.iter().any(String::is_empty)
    {
        return AuthorizationDecision::Deny;
    }
    let matching: Vec<_> = grants
        .iter()
        .filter(|grant| grant_matches(grant, caller, scope, verb))
        .collect();
    if matching.iter().any(|grant| {
        grant.granted_at <= now && grant.expires_at.map_or(true, |expiry| expiry > now)
    }) {
        return AuthorizationDecision::Allow;
    }
    if !matching.is_empty() {
        return AuthorizationDecision::Deny;
    }
    let owner = match scope {
        Scope::ExtNamespace { namespace } => registry.get(namespace).map(|spec| spec.owner),
        Scope::Dataset { .. } => None,
    };
    if let Some(owner) = owner {
        if verb == Verb::Write && owner == caller.app {
            return AuthorizationDecision::Allow;
        }
    }
    if policy.family_apps.iter().any(|app| app == &caller.app) {
        match scope {
            Scope::Dataset { name } if name == "policy" && verb == Verb::Write => {
                AuthorizationDecision::Deny
            }
            Scope::ExtNamespace { .. } if owner != Some(caller.app.as_str()) => {
                AuthorizationDecision::Deny
            }
            Scope::Dataset { .. } | Scope::ExtNamespace { .. } => AuthorizationDecision::Allow,
        }
    } else {
        AuthorizationDecision::NeedsPrompt
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct AuthorizationCase {
        name: String,
        family_apps: Vec<String>,
        app: String,
        scope: Scope,
        verb: Verb,
        grants: serde_json::Value,
        now: serde_json::Value,
        expected: AuthorizationDecision,
    }

    #[derive(Deserialize)]
    struct Timestamp(#[serde(deserialize_with = "super::super::scope::deserialize_timestamp")] i64);

    #[test]
    fn shared_authorization_cases() {
        let cases: Vec<AuthorizationCase> = serde_json::from_str(include_str!(
            "../../fixtures/social/policy/authorization.json"
        ))
        .unwrap();
        for case in cases {
            let actual = match (
                serde_json::from_value::<Vec<AppGrantBody>>(case.grants),
                serde_json::from_value::<Timestamp>(case.now),
            ) {
                (Ok(grants), Ok(Timestamp(now))) => authorize(
                    &AuthorizationPolicy {
                        family_apps: case.family_apps,
                    },
                    &grants,
                    &ExtRegistry::standard(),
                    &Caller { app: case.app },
                    &case.scope,
                    case.verb,
                    now,
                ),
                _ => AuthorizationDecision::Deny,
            };
            assert_eq!(actual, case.expected, "{}", case.name);
        }
    }
}
