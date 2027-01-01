//! pure app authorization over datasets and ext namespaces.

use serde::{Deserialize, Serialize};

use super::super::{AppGrantBody, Caller, Scope, Verb};
use crate::record::ExtRegistry;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
#[non_exhaustive]
pub struct AuthorizationPolicy {
    pub family_apps: Vec<String>,
    pub unlisted: UnlistedAppPolicy,
}

impl AuthorizationPolicy {
    pub fn new(family_apps: Vec<String>) -> Self {
        Self {
            family_apps,
            unlisted: UnlistedAppPolicy::Prompt,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum UnlistedAppPolicy {
    #[default]
    Prompt,
    Deny,
}

impl zod_gen::ZodSchema for UnlistedAppPolicy {
    fn zod_schema() -> String {
        "z.enum(['prompt', 'deny'])".to_owned()
    }
}

impl zod_gen::ZodSchema for AuthorizationPolicy {
    fn zod_schema() -> String {
        format!(
            "z.object({{ family_apps: z.array(z.string().min(1)).optional(), unlisted: {}.optional() }}).strict()",
            <UnlistedAppPolicy as zod_gen::ZodSchema>::zod_schema()
        )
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

pub(super) fn valid_timestamp(value: i64) -> bool {
    (0..=MAX_SAFE_TIMESTAMP).contains(&value)
}

pub(super) fn valid_scope(scope: &Scope) -> bool {
    match scope {
        Scope::Dataset { name } => matches!(
            name.as_str(),
            "profile" | "friends" | "contacts" | "groups" | "inbox" | "policy"
        ),
        Scope::ExtNamespace { namespace } => !namespace.is_empty(),
        Scope::Action { name } => valid_action_name(name),
    }
}

const MAX_ACTION_NAME: usize = 64;

/// `<area>:<action>`, each part lowercase ascii letters, digits, `_` or `-`.
fn valid_action_name(name: &str) -> bool {
    let part = |part: &str| {
        !part.is_empty()
            && part
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
    };
    name.len() <= MAX_ACTION_NAME
        && name
            .split_once(':')
            .is_some_and(|(area, action)| part(area) && part(action))
}

fn valid_grant(grant: &AppGrantBody) -> bool {
    grant.authorizable()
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
    if matching
        .iter()
        .any(|grant| grant.granted_at <= now && grant.expires_at.is_none_or(|expiry| expiry > now))
    {
        return AuthorizationDecision::Allow;
    }
    if !matching.is_empty() {
        return AuthorizationDecision::Deny;
    }
    let owner = match scope {
        Scope::ExtNamespace { namespace } => registry.get(namespace).map(|spec| spec.owner),
        Scope::Dataset { .. } | Scope::Action { .. } => None,
    };
    if let Some(owner) = owner {
        if verb == Verb::Write && owner == caller.app {
            return AuthorizationDecision::Allow;
        }
    }
    let defaulted = !matches!(scope, Scope::Action { .. });
    if defaulted && policy.family_apps.iter().any(|app| app == &caller.app) {
        match scope {
            Scope::Dataset { name } if name == "policy" && verb == Verb::Write => {
                AuthorizationDecision::Deny
            }
            Scope::ExtNamespace { .. } if owner != Some(caller.app.as_str()) => {
                AuthorizationDecision::Deny
            }
            Scope::Dataset { .. } | Scope::ExtNamespace { .. } | Scope::Action { .. } => {
                AuthorizationDecision::Allow
            }
        }
    } else {
        match policy.unlisted {
            UnlistedAppPolicy::Prompt => AuthorizationDecision::NeedsPrompt,
            UnlistedAppPolicy::Deny => AuthorizationDecision::Deny,
        }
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
        #[serde(default, deserialize_with = "present_value")]
        policy: Option<serde_json::Value>,
        app: String,
        #[serde(default)]
        caller: Option<serde_json::Value>,
        scope: serde_json::Value,
        verb: serde_json::Value,
        grants: serde_json::Value,
        now: serde_json::Value,
        expected: AuthorizationDecision,
    }

    #[derive(Deserialize)]
    struct Timestamp(#[serde(deserialize_with = "super::super::scope::deserialize_timestamp")] i64);

    fn present_value<'de, D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<serde_json::Value>, D::Error> {
        serde_json::Value::deserialize(deserializer).map(Some)
    }

    #[test]
    fn shared_authorization_cases() {
        let cases: Vec<AuthorizationCase> = serde_json::from_str(include_str!(
            "../../../fixtures/social/policy/authorization.json"
        ))
        .unwrap();
        for case in cases {
            let actual = match (
                serde_json::from_value::<Vec<AppGrantBody>>(case.grants),
                serde_json::from_value::<Timestamp>(case.now),
                serde_json::from_value::<Caller>(
                    case.caller
                        .unwrap_or_else(|| serde_json::json!({"app": case.app})),
                ),
                serde_json::from_value::<Scope>(case.scope),
                serde_json::from_value::<Verb>(case.verb),
                serde_json::from_value::<AuthorizationPolicy>(
                    case.policy
                        .unwrap_or_else(|| serde_json::json!({"family_apps": case.family_apps})),
                ),
            ) {
                (Ok(grants), Ok(Timestamp(now)), Ok(caller), Ok(scope), Ok(verb), Ok(policy)) => {
                    authorize(
                        &policy,
                        &grants,
                        &ExtRegistry::standard(),
                        &caller,
                        &scope,
                        verb,
                        now,
                    )
                }
                _ => AuthorizationDecision::Deny,
            };
            assert_eq!(actual, case.expected, "{}", case.name);
        }
    }
}
