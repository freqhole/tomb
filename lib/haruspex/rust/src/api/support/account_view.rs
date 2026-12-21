use crate::account::Account;
use crate::acl::Role;
use serde::{Deserialize, Serialize};
use zod_gen_derive::ZodSchema;

use super::super::wire_id;

#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AccountView {
    pub id: String,
    pub username: String,
    pub role: Role,
    pub created_at: i64,
    pub deleted_at: Option<i64>,
    pub metadata: Option<serde_json::Value>,
}

impl From<Account> for AccountView {
    fn from(account: Account) -> Self {
        Self {
            id: wire_id(account.id),
            username: account.username,
            role: account.role,
            created_at: account.created_at,
            deleted_at: account.deleted_at,
            metadata: account.metadata,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn converts_live_and_deleted_accounts() {
        for deleted_at in [None, Some(123)] {
            let account = Account {
                id: Uuid::parse_str("01234567-89ab-cdef-0123-456789abcdef").unwrap(),
                username: "test".into(),
                role: Role::Member,
                created_at: 42,
                deleted_at,
                metadata: Some(serde_json::json!({"key": "value"})),
            };
            let view = AccountView::from(account.clone());
            assert_eq!(view.id, "0123456789abcdef0123456789abcdef");
            assert_eq!(view.username, account.username);
            assert_eq!(view.role, account.role);
            assert_eq!(view.created_at, account.created_at);
            assert_eq!(view.deleted_at, account.deleted_at);
            assert_eq!(view.metadata, account.metadata);
        }
    }

    #[test]
    fn schema_uses_the_serialized_role_values() {
        use zod_gen::ZodSchema;

        let schema = AccountView::zod_schema();
        for role in Role::ALL {
            assert!(schema.contains(&format!("'{}'", role.as_str())));
        }
    }
}
