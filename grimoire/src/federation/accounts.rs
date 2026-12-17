use crate::response::GrimoireResponse;
use crate::users::accounts::{
    account_store, identity_id_for_user, user_from_account, ACCOUNT_GRANTED_BY,
};
use crate::users::api_keys;
use crate::users::lookup;
use crate::users::models::{AuthError, AuthResult, User, UserRole};
use haruspex::account::{Account, AccountStore};
use haruspex::error::StoreError;
use time::OffsetDateTime;
use uuid::Uuid;

/// find a federated user by haruspex id, including only active accounts.
pub async fn find_user_by_haruspex_id(haruspex_user_id: &str) -> AuthResult<Option<User>> {
    Ok(find_user_by_haruspex_id_include_deleted(haruspex_user_id)
        .await?
        .filter(|user| user.deleted_at.is_none()))
}

/// find a federated user by haruspex id, including soft-deleted accounts.
pub async fn find_user_by_haruspex_id_include_deleted(
    haruspex_user_id: &str,
) -> AuthResult<Option<User>> {
    Ok(account_store()
        .await?
        .find_by_metadata_text("haruspex_user_id", haruspex_user_id)
        .await?
        .map(user_from_account))
}

/// the identity id for a user id; a value that is not an id can only be a
/// user that does not exist.
pub(crate) fn require_identity_id(user_id: &str) -> AuthResult<Uuid> {
    identity_id_for_user(user_id).ok_or(AuthError::UserNotFound)
}

/// map account-store errors to grimoire's user errors.
pub(crate) fn account_error(error: StoreError, username: &str) -> AuthError {
    match error {
        StoreError::NotFound => AuthError::UserNotFound,
        StoreError::Conflict(_) => AuthError::UserAlreadyExists {
            username: username.to_string(),
        },
        error => error.into(),
    }
}

/// restore a soft-deleted account without an actor; requests go through
/// `restore_user_as`.
pub async fn restore_user(user_id: &str) -> AuthResult<User> {
    let account = account_store()
        .await?
        .set_deleted_at(require_identity_id(user_id)?, None)
        .await
        .map_err(|error| account_error(error, ""))?;
    Ok(user_from_account(account))
}

/// create a user with haruspex identity for federation sync.
pub async fn create_federated_user(
    username: &str,
    haruspex_user_id: &str,
    role: UserRole,
    avatar_url: Option<&str>,
) -> AuthResult<User> {
    let mut metadata = serde_json::json!({ "haruspex_user_id": haruspex_user_id });
    if let Some(url) = avatar_url {
        metadata["avatar_url"] = serde_json::json!(url);
    }
    let account = Account {
        id: Uuid::new_v4(),
        username: username.to_string(),
        role,
        created_at: OffsetDateTime::now_utc().unix_timestamp(),
        deleted_at: None,
        metadata: Some(metadata),
    };
    let account = account_store()
        .await?
        .create(account, ACCOUNT_GRANTED_BY)
        .await
        .map_err(|error| account_error(error, username))?;
    Ok(user_from_account(account))
}

/// update a federated user's profile.
pub async fn update_federated_user_profile(
    user_id: &str,
    username: &str,
    avatar_url: Option<&str>,
) -> AuthResult<User> {
    let identity_id = require_identity_id(user_id)?;
    let accounts = account_store().await?;
    let mut account = accounts
        .rename(identity_id, username)
        .await
        .map_err(|error| account_error(error, username))?;
    if let Some(url) = avatar_url {
        account = accounts
            .patch_metadata(identity_id, serde_json::json!({ "avatar_url": url }))
            .await?;
    }
    Ok(user_from_account(account))
}

/// create or update a federated user from haruspex sync.
pub async fn sync_federated_user(
    username: &str,
    haruspex_user_id: &str,
    role: UserRole,
    avatar_url: Option<&str>,
) -> GrimoireResponse<User> {
    let ensure_key = |user: User| async move { api_keys::ensure_api_key(user).await };

    let existing = match find_user_by_haruspex_id(haruspex_user_id).await {
        Ok(user) => user,
        Err(error) => {
            return GrimoireResponse::failure("failed to find federated user", vec![error.into()]);
        }
    };
    if let Some(existing) = existing {
        match update_federated_user_profile(&existing.id, username, avatar_url).await {
            Ok(user) => return ensure_key(user).await,
            Err(err) => {
                return GrimoireResponse::failure(
                    "failed to update federated user",
                    vec![err.into()],
                )
            }
        }
    }

    let deleted = match find_user_by_haruspex_id_include_deleted(haruspex_user_id).await {
        Ok(user) => user,
        Err(error) => {
            return GrimoireResponse::failure("failed to find federated user", vec![error.into()]);
        }
    };
    if let Some(deleted) = deleted {
        if deleted.deleted_at.is_some() {
            match restore_user(&deleted.id).await {
                Ok(_) => {
                    match update_federated_user_profile(&deleted.id, username, avatar_url).await {
                        Ok(user) => return ensure_key(user).await,
                        Err(err) => {
                            return GrimoireResponse::failure(
                                "failed to update restored user",
                                vec![err.into()],
                            )
                        }
                    }
                }
                Err(err) => {
                    return GrimoireResponse::failure(
                        "failed to restore deleted user",
                        vec![err.into()],
                    )
                }
            }
        }
    }

    match lookup::find_user_by_username(username).await {
        Ok(Some(_)) => GrimoireResponse::failure(
            "username already exists; identity was not linked",
            vec![AuthError::UserAlreadyExists {
                username: username.to_string(),
            }
            .into()],
        ),
        Ok(None) => match create_federated_user(username, haruspex_user_id, role, avatar_url).await
        {
            Ok(user) => ensure_key(user).await,
            Err(err) => {
                GrimoireResponse::failure("failed to create federated user", vec![err.into()])
            }
        },
        Err(err) => GrimoireResponse::failure("failed to check existing user", vec![err.into()]),
    }
}

/// get a user by haruspex id.
pub async fn get_by_haruspex_user_id(haruspex_user_id: &str) -> GrimoireResponse<User> {
    match find_user_by_haruspex_id(haruspex_user_id).await {
        Ok(Some(user)) => GrimoireResponse::success("User found", user),
        Ok(None) => {
            GrimoireResponse::failure("User not found", vec![AuthError::UserNotFound.into()])
        }
        Err(err) => GrimoireResponse::failure("Failed to find user", vec![err.into()]),
    }
}
