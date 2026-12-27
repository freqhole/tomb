//! declared app action scopes and the scopes a live role on a resource gives.
//!
//! the host's trusted app composition declares each action once (minimum role,
//! the lowest role that gets it by default, whether an access group may assign
//! it). a role's scopes are its defaults plus the declared, group-assignable
//! scopes of the identity's access groups on that exact resource, never more.

use serde::{Deserialize, Serialize};

use super::{Resource, Role};
use crate::group::Group;
use crate::social::{Scope, ScopedVerb, Verb};

/// the most actions one app may declare.
pub const MAX_ACTION_SCOPES: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[non_exhaustive]
pub struct ActionScope {
    pub scope: ScopedVerb,
    /// below this role the scope is never effective, whatever grants it.
    pub min_role: Role,
    /// roles at or above this get the scope without a group.
    pub default_role: Option<Role>,
    /// whether an access group may hand the scope to a lower role.
    pub group_assignable: bool,
}

impl ActionScope {
    pub fn new(
        scope: ScopedVerb,
        min_role: Role,
        default_role: Option<Role>,
        group_assignable: bool,
    ) -> Self {
        Self {
            scope,
            min_role,
            default_role,
            group_assignable,
        }
    }
}

/// a validated, bounded set of action declarations for one app.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "Vec<ActionScope>")]
pub struct ActionScopes(Vec<ActionScope>);

impl TryFrom<Vec<ActionScope>> for ActionScopes {
    type Error = &'static str;

    fn try_from(actions: Vec<ActionScope>) -> Result<Self, Self::Error> {
        Self::new(actions)
    }
}

impl ActionScopes {
    /// rejects a non-action or malformed scope, a duplicate (scope, verb), a
    /// root or blocked role, a default below the minimum, a group-assignable
    /// admin power, or more than `MAX_ACTION_SCOPES` entries.
    pub fn new(actions: Vec<ActionScope>) -> Result<Self, &'static str> {
        if actions.len() > MAX_ACTION_SCOPES {
            return Err("too many action scopes");
        }
        for (index, action) in actions.iter().enumerate() {
            if !matches!(action.scope.scope, Scope::Action { .. }) || !action.scope.scope.is_valid()
            {
                return Err("an action scope needs a well-formed action name");
            }
            if actions[..index]
                .iter()
                .any(|earlier| earlier.scope == action.scope)
            {
                return Err("duplicate action scope");
            }
            if !action.min_role.is_assignable()
                || action
                    .default_role
                    .is_some_and(|role| !role.is_assignable() || role < action.min_role)
            {
                return Err(
                    "action roles must be viewer, member or admin, default at least the minimum",
                );
            }
            if action.group_assignable && action.min_role.is_admin() {
                return Err("an admin action cannot be group assignable");
            }
        }
        Ok(Self(actions))
    }

    pub fn iter(&self) -> impl Iterator<Item = &ActionScope> {
        self.0.iter()
    }
}

/// the scopes `role` holds on `resource`: its declared defaults plus the
/// declared, group-assignable scopes of `groups` owned by exactly `resource`,
/// each only at or above the action's minimum role, once per (scope, verb).
/// no role, or anything below viewer, holds nothing.
pub fn effective_scopes(
    role: Option<Role>,
    actions: &ActionScopes,
    groups: &[Group],
    resource: &Resource,
) -> Vec<ScopedVerb> {
    let Some(role) = role.filter(|role| *role >= Role::Viewer) else {
        return Vec::new();
    };
    actions
        .iter()
        .filter(|action| role >= action.min_role)
        .filter(|action| {
            action.default_role.is_some_and(|default| role >= default)
                || action.group_assignable
                    && groups.iter().any(|group| {
                        group.resource.as_ref() == Some(resource)
                            && group.scopes.contains(&action.scope)
                    })
        })
        .map(|action| action.scope.clone())
        .collect()
}

/// a live standing on one resource: never blocked, removed or expired.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EffectiveAccess {
    pub role: Role,
    pub scopes: Vec<ScopedVerb>,
}

impl EffectiveAccess {
    pub fn allows(&self, scope: &Scope, verb: Verb) -> bool {
        self.scopes
            .iter()
            .any(|entry| entry.scope == *scope && entry.verb == verb)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn action(name: &str, min: Role, default: Option<Role>, assignable: bool) -> ActionScope {
        ActionScope::new(
            ScopedVerb::new(Scope::action(name), Verb::Write),
            min,
            default,
            assignable,
        )
    }

    #[test]
    fn declarations_are_bounded_well_formed_actions_on_assignable_roles() {
        let paint = action("wall:paint", Role::Member, Some(Role::Member), false);
        let dataset = ActionScope::new(
            ScopedVerb::new(
                Scope::Dataset {
                    name: "profile".to_string(),
                },
                Verb::Read,
            ),
            Role::Viewer,
            None,
            false,
        );
        let too_many = (0..=MAX_ACTION_SCOPES)
            .map(|n| action(&format!("wall:a{n}"), Role::Viewer, None, false))
            .collect::<Vec<_>>();
        for invalid in [
            vec![dataset],
            vec![action("paint", Role::Member, None, false)],
            vec![paint.clone(), paint.clone()],
            vec![action("wall:x", Role::Blocked, None, false)],
            vec![action("wall:x", Role::Root, None, false)],
            vec![action("wall:x", Role::Viewer, Some(Role::Root), false)],
            vec![action("wall:x", Role::Member, Some(Role::Viewer), false)],
            vec![action("wall:reset", Role::Admin, Some(Role::Admin), true)],
            too_many[..].to_vec(),
        ] {
            assert!(ActionScopes::new(invalid.clone()).is_err(), "{invalid:?}");
        }
        assert!(ActionScopes::new(too_many[..MAX_ACTION_SCOPES].to_vec()).is_ok());
        let json = serde_json::to_value(vec![paint.clone(), paint]).unwrap();
        assert!(serde_json::from_value::<ActionScopes>(json).is_err());
    }
}
