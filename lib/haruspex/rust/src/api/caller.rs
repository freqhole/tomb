//! the authenticated party making an api request.

use crate::acl::Role;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// transports authenticate the caller and construct this; handlers use it for
/// authorization decisions.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Caller {
    pub user_id: String,
    pub username: String,
    pub role: Role,
}

impl Caller {
    pub fn new(user_id: impl Into<String>, username: impl Into<String>, role: Role) -> Self {
        Self {
            user_id: user_id.into(),
            username: username.into(),
            role,
        }
    }

    pub fn is_admin(&self) -> bool {
        self.role.has_privilege(Role::Admin)
    }

    pub fn is_member(&self) -> bool {
        self.role.has_privilege(Role::Member)
    }

    /// the account this caller acts as: a caller's `user_id` is its account's
    /// identity id (32 hex characters). anything else names no account.
    pub fn account_id(&self) -> Option<Uuid> {
        Uuid::parse_str(&self.user_id).ok()
    }
}

/// an account id as clients see it: 32 hex characters, no dashes.
pub fn wire_id(id: Uuid) -> String {
    id.simple().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn privilege_helpers_follow_the_role_order() {
        let caller = |role| Caller::new("id", "name", role);
        assert!(caller(Role::Root).is_admin());
        assert!(caller(Role::Admin).is_admin());
        assert!(!caller(Role::Member).is_admin());
        assert!(caller(Role::Member).is_member());
        assert!(!caller(Role::Viewer).is_member());
    }
}
