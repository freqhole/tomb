//! account knock acceptance with an explicit account choice.

use async_trait::async_trait;

use super::{KnockOutcome, KnockPolicy, PolicyError};
use crate::identity::Identity;
use crate::stores::knock_store::{KnockRecord, KnockScope, KnockStatus};
use crate::stores::Role;

/// the responder chooses whether to create an account or link an existing one.
#[derive(Debug, Clone)]
pub enum AccountKnockChoice {
    Create {
        username_override: Option<String>,
        role: Role,
    },
    LinkExisting {
        account_id: String,
    },
}

/// account operations supplied by the host while its account store is migrated.
#[async_trait]
pub trait AccountKnockAccounts: Send + Sync {
    type Account: Send + Sync;

    async fn get_account(&self, account_id: &str) -> Result<Self::Account, PolicyError>;
    async fn create_account(
        &self,
        username: &str,
        role: Role,
    ) -> Result<Self::Account, PolicyError>;
    async fn link_device(
        &self,
        account: &Self::Account,
        node_id: &str,
    ) -> Result<Identity, PolicyError>;
}

/// default account acceptance; apps can implement `KnockPolicy` differently.
pub struct AccountKnockPolicy<'a, A: AccountKnockAccounts> {
    pub accounts: &'a A,
    pub choice: AccountKnockChoice,
}

#[async_trait]
impl<A: AccountKnockAccounts> KnockPolicy for AccountKnockPolicy<'_, A> {
    async fn on_accept(&self, knock: &KnockRecord) -> Result<KnockOutcome, PolicyError> {
        let requested_username = match &knock.scope {
            KnockScope::Account { requested_username } => requested_username.as_deref(),
            KnockScope::Browse | KnockScope::Resource { .. } => {
                return Err(PolicyError::new("knock scope is not an account request"));
            }
        };
        let account = match &self.choice {
            AccountKnockChoice::LinkExisting { account_id } => {
                self.accounts.get_account(account_id).await?
            }
            AccountKnockChoice::Create {
                username_override,
                role,
            } => {
                let username = username_override
                    .as_deref()
                    .or(requested_username)
                    .filter(|name| !name.is_empty())
                    .ok_or_else(|| PolicyError::new("no username available for this knock"))?;
                self.accounts.create_account(username, *role).await?
            }
        };
        let identity = self.accounts.link_device(&account, &knock.node_id).await?;
        Ok(KnockOutcome {
            status: KnockStatus::Accepted,
            granted_role: None,
            granted_resource_ids: None,
            account: Some(identity),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stores::knock_store::KnockDirection;
    use std::sync::Mutex;
    use uuid::Uuid;

    #[derive(Default)]
    struct Accounts {
        calls: Mutex<Vec<String>>,
    }

    #[async_trait]
    impl AccountKnockAccounts for Accounts {
        type Account = String;

        async fn get_account(&self, account_id: &str) -> Result<String, PolicyError> {
            self.calls.lock().unwrap().push(format!("get:{account_id}"));
            Ok(account_id.to_string())
        }

        async fn create_account(&self, username: &str, _role: Role) -> Result<String, PolicyError> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("create:{username}"));
            if username == "taken" {
                return Err(PolicyError::new("username already exists"));
            }
            Ok(username.to_string())
        }

        async fn link_device(
            &self,
            account: &String,
            node_id: &str,
        ) -> Result<Identity, PolicyError> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("link:{account}:{node_id}"));
            Ok(Identity {
                id: Uuid::new_v4(),
                username: Some(account.clone()),
                created_at: 1,
                metadata: None,
                deleted_at: None,
            })
        }
    }

    fn knock(scope: KnockScope) -> KnockRecord {
        KnockRecord {
            id: Uuid::new_v4(),
            node_id: "peer".into(),
            direction: KnockDirection::Inbound,
            scope,
            message: String::new(),
            status: KnockStatus::Pending,
            created_at: 1,
            processed_at: None,
            processed_by: None,
            decisions: vec![],
            metadata: None,
        }
    }

    #[tokio::test]
    async fn create_does_not_link_a_matching_existing_username() {
        let accounts = Accounts::default();
        let policy = AccountKnockPolicy {
            accounts: &accounts,
            choice: AccountKnockChoice::Create {
                username_override: None,
                role: Role::Member,
            },
        };
        let request = knock(KnockScope::Account {
            requested_username: Some("taken".into()),
        });
        assert!(policy.on_accept(&request).await.is_err());
        assert_eq!(*accounts.calls.lock().unwrap(), ["create:taken"]);
    }

    #[tokio::test]
    async fn explicit_account_link_does_not_require_a_username() {
        let accounts = Accounts::default();
        let policy = AccountKnockPolicy {
            accounts: &accounts,
            choice: AccountKnockChoice::LinkExisting {
                account_id: "chosen".into(),
            },
        };
        let request = knock(KnockScope::Account {
            requested_username: None,
        });
        let outcome = policy.on_accept(&request).await.unwrap();
        assert_eq!(outcome.account.unwrap().username.as_deref(), Some("chosen"));
        assert_eq!(
            *accounts.calls.lock().unwrap(),
            ["get:chosen", "link:chosen:peer"]
        );
    }

    #[tokio::test]
    async fn create_uses_override_and_rejects_non_account_scope() {
        let accounts = Accounts::default();
        let policy = AccountKnockPolicy {
            accounts: &accounts,
            choice: AccountKnockChoice::Create {
                username_override: Some("chosen".into()),
                role: Role::Viewer,
            },
        };
        assert!(policy.on_accept(&knock(KnockScope::Browse)).await.is_err());
        policy
            .on_accept(&knock(KnockScope::Account {
                requested_username: Some("requested".into()),
            }))
            .await
            .unwrap();
        assert_eq!(
            *accounts.calls.lock().unwrap(),
            ["create:chosen", "link:chosen:peer"]
        );
    }
}
