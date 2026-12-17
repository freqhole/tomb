use crate::database;
use crate::response::{GrimoireResponse, Respond};
use crate::users::accounts::{identity_id_for_user, user_from_account};
use crate::users::models::{ApiKeyStatusResponse, User};
use haruspex::auth::sqlite::SqliteAuthStore;
use haruspex::auth::{ApiKeyError, ManagedApiKeyStore};
use haruspex::error::StoreError;
use uuid::Uuid;

async fn key_store() -> Result<SqliteAuthStore, ApiKeyError> {
    let pool = database::connect_haruspex().await.map_err(|error| {
        ApiKeyError::Store(StoreError::Conflict(format!(
            "failed to open the auth store: {error}"
        )))
    })?;
    Ok(SqliteAuthStore::new(pool))
}

fn key_account(user_id: &str) -> Result<Uuid, ApiKeyError> {
    identity_id_for_user(user_id).ok_or(ApiKeyError::AccountNotFound)
}

/// generate and set an api key for a user.
pub async fn generate_api_key(user_id: &str) -> GrimoireResponse<User> {
    let result = async {
        let (account, key) = key_store().await?.issue_key(key_account(user_id)?).await?;
        Ok::<_, ApiKeyError>(User {
            api_key: Some(key),
            ..user_from_account(account)
        })
    }
    .await;
    result.respond("API key generated successfully")
}

/// revoke a user's api key.
pub async fn revoke_api_key(user_id: &str) -> GrimoireResponse<User> {
    let result = async {
        let account = key_store().await?.revoke_key(key_account(user_id)?).await?;
        Ok::<_, ApiKeyError>(user_from_account(account))
    }
    .await;
    result.respond("API key revoked successfully")
}

/// check whether an account has an active api key.
pub async fn api_key_status(user_id: &str) -> GrimoireResponse<ApiKeyStatusResponse> {
    let result = async {
        let has_api_key = key_store().await?.has_key(key_account(user_id)?).await?;
        Ok::<_, ApiKeyError>(ApiKeyStatusResponse {
            has_api_key,
            api_key_preview: None,
        })
    }
    .await;
    result.respond("api key status retrieved")
}

/// ensure a user has an api key, returning only a newly issued key.
pub async fn ensure_api_key(user: User) -> GrimoireResponse<User> {
    let result = async {
        let (_, key) = key_store()
            .await?
            .ensure_key(key_account(&user.id)?)
            .await?;
        let issued = key.is_some();
        Ok::<_, ApiKeyError>((
            User {
                api_key: key,
                ..user
            },
            issued,
        ))
    }
    .await;
    result
        .respond_with(|(_, issued)| {
            if *issued {
                "api key generated for federated user".to_string()
            } else {
                "user already has api key".to_string()
            }
        })
        .map(|(user, _)| user)
}
