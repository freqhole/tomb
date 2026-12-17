use crate::response::GrimoireResponse;
use crate::users::accounts::{account_store, identity_id_for_user, user_from_account};
use crate::users::devices::managed_devices;
use crate::users::models::{AuthError, AuthResult, User};
use haruspex::account::{Account, AccountStore};
use haruspex::auth::sqlite::SqliteAuthStore;
use haruspex::auth::{AuthFailure, AuthResolver};
use haruspex::device::ManagedDeviceStore;

/// a credential that does not resolve is "no user", not an error; only a
/// failing store is.
fn resolved(result: Result<Account, AuthFailure>) -> AuthResult<Option<Account>> {
    match result {
        Ok(account) => Ok(Some(account)),
        Err(AuthFailure::Store(error)) => Err(error.into()),
        Err(_) => Ok(None),
    }
}

async fn auth_store() -> AuthResult<SqliteAuthStore> {
    Ok(SqliteAuthStore::new(
        crate::database::connect_haruspex().await?,
    ))
}

/// find a user by id, including soft-deleted accounts.
pub async fn find_user_by_id(user_id: &str) -> AuthResult<Option<User>> {
    let Some(identity_id) = identity_id_for_user(user_id) else {
        return Ok(None);
    };
    Ok(account_store()
        .await?
        .get(identity_id)
        .await?
        .map(user_from_account))
}

pub(crate) async fn find_user_by_username(username: &str) -> AuthResult<Option<User>> {
    Ok(account_store()
        .await?
        .find_by_username(username)
        .await?
        .map(user_from_account))
}

async fn find_user_by_api_key(api_key: &str) -> AuthResult<Option<User>> {
    Ok(
        resolved(auth_store().await?.by_api_key(api_key).await)?.map(|account| User {
            api_key: Some(api_key.to_string()),
            ..user_from_account(account)
        }),
    )
}

async fn find_first_root_user() -> AuthResult<Option<User>> {
    Ok(account_store()
        .await?
        .first_root()
        .await?
        .map(user_from_account))
}

async fn find_user_by_node_id(node_id: &str) -> AuthResult<Option<User>> {
    Ok(resolved(auth_store().await?.by_node_id(node_id).await)?.map(user_from_account))
}

/// get a user by id.
pub async fn get_user(user_id: &str) -> GrimoireResponse<User> {
    match find_user_by_id(user_id).await {
        Ok(Some(user)) => GrimoireResponse::success("User found", user),
        Ok(None) => {
            GrimoireResponse::failure("User not found", vec![AuthError::UserNotFound.into()])
        }
        Err(err) => GrimoireResponse::failure("Failed to get user", vec![err.into()]),
    }
}

/// get the first root user (oldest created).
pub async fn get_first_root_user() -> GrimoireResponse<User> {
    match find_first_root_user().await {
        Ok(Some(user)) => GrimoireResponse::success("Root user found", user),
        Ok(None) => {
            GrimoireResponse::failure("No root user exists", vec![AuthError::UserNotFound.into()])
        }
        Err(err) => GrimoireResponse::failure("Failed to get root user", vec![err.into()]),
    }
}

/// get a user by username.
pub async fn get_user_by_username(username: &str) -> GrimoireResponse<User> {
    match find_user_by_username(username).await {
        Ok(Some(user)) => GrimoireResponse::success("User found", user),
        Ok(None) => GrimoireResponse::failure(
            "User not found",
            vec![AuthError::UserNotFoundByUsername {
                username: username.to_string(),
            }
            .into()],
        ),
        Err(err) => GrimoireResponse::failure("Failed to get user", vec![err.into()]),
    }
}

/// get a user by API key.
pub async fn get_user_by_api_key(api_key: &str) -> GrimoireResponse<User> {
    match find_user_by_api_key(api_key).await {
        Ok(Some(user)) => GrimoireResponse::success("User found", user),
        Ok(None) => {
            GrimoireResponse::failure("User not found", vec![AuthError::InvalidApiKey.into()])
        }
        Err(err) => GrimoireResponse::failure("Failed to get user", vec![err.into()]),
    }
}

/// find a user by node id.
pub async fn get_user_by_node_id(node_id: &str) -> GrimoireResponse<User> {
    match find_user_by_node_id(node_id).await {
        Ok(Some(user)) => GrimoireResponse::success("User found", user),
        Ok(None) => GrimoireResponse::failure(
            "User not found for node_id",
            vec![AuthError::UserNotFound.into()],
        ),
        Err(err) => GrimoireResponse::failure("Failed to find user", vec![err.into()]),
    }
}

/// find a user by peer node id.
pub async fn get_user_by_peer_node_id(node_id: &str) -> GrimoireResponse<User> {
    match find_user_by_node_id(node_id).await {
        Ok(Some(user)) => GrimoireResponse::success("User found", user),
        Ok(None) => GrimoireResponse::failure(
            "User not found for node_id",
            vec![AuthError::UserNotFound.into()],
        ),
        Err(err) => GrimoireResponse::failure("Failed to find user", vec![err.into()]),
    }
}

/// check if any active peer nodes exist.
pub async fn has_peer_nodes() -> bool {
    match managed_devices().await {
        Ok(devices) => devices.has_active_devices().await.unwrap_or(false),
        Err(_) => false,
    }
}
