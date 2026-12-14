//! temporary account adapter for shared knock acceptance.

use async_trait::async_trait;
use haruspex::acl::Role;
use haruspex::identity::sqlite::SqliteIdentityStore;
use haruspex::identity::Identity;
use haruspex::identity::IdentityStore;
use haruspex::knock::{AccountKnockAccounts, PolicyError};

use super::haruspex_bridge;
use crate::response::GrimoireResponse;
use crate::users::repository::UserRepository;
use crate::users::{CreateUserRequest, User, UserRole, UserService};

pub(crate) struct GrimoireKnockAccounts;

fn response_data<T>(response: GrimoireResponse<T>) -> Result<T, PolicyError> {
    if response.success {
        return response.data.ok_or_else(|| {
            PolicyError::new(format!("{}: missing response data", response.message))
        });
    }
    let details = response
        .errors
        .iter()
        .map(|error| error.detail.as_str())
        .collect::<Vec<_>>()
        .join("; ");
    if details.is_empty() {
        Err(PolicyError::new(response.message))
    } else {
        Err(PolicyError::new(format!("{}: {details}", response.message)))
    }
}

#[async_trait]
impl AccountKnockAccounts for GrimoireKnockAccounts {
    type Account = User;

    async fn get_account(&self, account_id: &str) -> Result<User, PolicyError> {
        let user = UserRepository::new()
            .find_user_by_id(account_id)
            .await
            .map_err(|error| PolicyError::new(format!("failed to load user: {error}")))?
            .ok_or_else(|| PolicyError::new(format!("user not found: {account_id}")))?;
        if user.deleted_at.is_some() {
            return Err(PolicyError::new("cannot link a deleted user"));
        }
        Ok(user)
    }

    async fn create_account(&self, username: &str, role: Role) -> Result<User, PolicyError> {
        let role = match role {
            Role::Root => UserRole::Root,
            Role::Admin => UserRole::Admin,
            Role::Member => UserRole::Member,
            Role::Viewer => UserRole::Viewer,
        };
        response_data(
            UserService::new()
                .register_user(&CreateUserRequest {
                    username: username.to_string(),
                    role: Some(role),
                    invite_code: None,
                })
                .await,
        )
    }

    async fn link_device(&self, user: &User, node_id: &str) -> Result<Identity, PolicyError> {
        response_data(
            UserService::new()
                .add_peer_node(&user.id, node_id, None)
                .await,
        )?;

        let pool = crate::database::connect_haruspex()
            .await
            .map_err(|error| PolicyError::new(format!("database error: {error}")))?;
        let identities = SqliteIdentityStore::new(pool);
        let identity_id = haruspex_bridge::checked_identity_id_for_user(&identities, &user.id)
            .await
            .map_err(|error| PolicyError::new(format!("failed to check identity: {error}")))?;
        identities
            .get_identity(identity_id)
            .await
            .map_err(|error| PolicyError::new(format!("failed to load identity: {error}")))?
            .ok_or_else(|| PolicyError::new("linked account identity not found"))
    }
}
