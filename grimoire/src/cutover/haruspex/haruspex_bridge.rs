// CUTOVER(0.2.0): this bridge exists because grimoire and haruspex use different user id types; can be deleted once grimoire adopts haruspex identity ids directly

//! temporarily translates between grimoire's own user id representation
//! (`user_accountz.id`, a short random hex string) and haruspex's identity
//! model (`Identity.id: Uuid`).
//!
//! haruspex owns its own sqlite database and knows nothing about grimoire's
//! user table, so the two id spaces need an explicit bridge wherever
//! webauthn ceremony code has to talk to both. the bridge stores grimoire's
//! user id in the haruspex identity's `metadata` field, so a haruspex
//! identity id can always be resolved back to the grimoire user that owns
//! it - this is needed for the discoverable login flow, where the identity
//! is only known once the ceremony has already completed.

use haruspex::error::StoreError;
use haruspex::identity::Identity;
use haruspex::identity::IdentityStore;
use haruspex::identity::IdentityUniqueMetadataStore;
use uuid::Uuid;

/// namespace used to derive a stable haruspex identity id from a grimoire
/// user id. arbitrary but fixed - the same grimoire user id always derives
/// the same identity id.
const GRIMOIRE_USER_NAMESPACE: Uuid = Uuid::from_bytes([
    0x9a, 0x1e, 0x3b, 0x77, 0x0c, 0x0a, 0x4b, 0x63, 0x9a, 0x6e, 0x0e, 0x9f, 0x0b, 0x1d, 0x2a, 0x5c,
]);

/// deterministically derive a haruspex identity id for an existing grimoire
/// user. callers accessing stored identity data must also check its mapping.
pub(crate) fn identity_id_for_existing_user(user_id: &str) -> Uuid {
    Uuid::new_v5(&GRIMOIRE_USER_NAMESPACE, user_id.as_bytes())
}

/// check the derived identity's mapping without creating or changing it.
/// a missing identity retains the existing no-row behavior. this check is
/// not atomic with later operations or a global uniqueness check.
pub(crate) async fn checked_identity_id_for_user(
    identities: &dyn IdentityStore,
    user_id: &str,
) -> Result<Uuid, StoreError> {
    let id = identity_id_for_existing_user(user_id);
    checked_identity_for_user(identities, user_id).await?;
    Ok(id)
}

pub(crate) async fn checked_identity_for_user(
    identities: &dyn IdentityStore,
    user_id: &str,
) -> Result<Option<Identity>, StoreError> {
    let id = identity_id_for_existing_user(user_id);
    let identity = identities.get_identity(id).await?;
    if let Some(identity) = &identity {
        if !identity_maps_to_user(identity, user_id) {
            return Err(StoreError::Conflict(
                "identity does not have the expected account mapping".to_string(),
            ));
        }
    }
    Ok(identity)
}

pub(crate) fn identity_maps_to_user(identity: &Identity, user_id: &str) -> bool {
    grimoire_user_id_from_identity(identity) == Some(user_id)
}

pub(crate) fn grimoire_user_id_from_identity(identity: &Identity) -> Option<&str> {
    identity
        .metadata
        .as_ref()
        .and_then(|metadata| metadata.get("grimoire_user_id"))
        .and_then(serde_json::Value::as_str)
}

pub(crate) fn checked_grimoire_user_id_from_identity(
    identity: &Identity,
) -> Result<Option<&str>, StoreError> {
    let Some(user_id) = grimoire_user_id_from_identity(identity) else {
        return Ok(None);
    };
    if identity.id != identity_id_for_existing_user(user_id) {
        return Err(StoreError::Conflict(
            "account identity does not match the current ID mapping".to_string(),
        ));
    }
    Ok(Some(user_id))
}

/// ensure a haruspex identity exists (with current username and the
/// `grimoire_user_id` metadata link) for an already-existing grimoire user,
/// returning its identity id. call this whenever the grimoire user is known
/// up front (account-link registration, targeted login).
pub(crate) async fn ensure_identity_for_user(
    identities: &dyn IdentityUniqueMetadataStore,
    user_id: &str,
    username: &str,
    now: i64,
) -> Result<Uuid, StoreError> {
    let id = identity_id_for_existing_user(user_id);
    let current = identities.get_identity(id).await?;
    let identity = match &current {
        Some(identity) => {
            if identity.deleted_at.is_some() {
                return Err(StoreError::Conflict("identity is deleted".to_string()));
            }
            if !identity_maps_to_user(identity, user_id) {
                return Err(StoreError::Conflict(
                    "identity does not have the expected account mapping".to_string(),
                ));
            }
            let mut identity = identity.clone();
            identity.username = Some(username.to_string());
            identity
        }
        None => identity_for_user(user_id, username, now),
    };
    if !identities
        .compare_and_set_with_unique_metadata(current.as_ref(), identity, "grimoire_user_id")
        .await?
    {
        return Err(StoreError::Conflict(
            "identity changed while preparing the account; retry".to_string(),
        ));
    }
    Ok(id)
}

fn identity_for_user(user_id: &str, username: &str, now: i64) -> Identity {
    Identity {
        id: identity_id_for_existing_user(user_id),
        username: Some(username.to_string()),
        created_at: now,
        metadata: Some(serde_json::json!({ "grimoire_user_id": user_id })),
        deleted_at: None,
    }
}

#[cfg(feature = "webauthn")]
pub(crate) async fn active_login_identity(
    identities: &dyn IdentityUniqueMetadataStore,
    username: &str,
    now: i64,
) -> crate::users::models::AuthResult<Option<(Uuid, String)>> {
    let Some(user) = crate::users::repository::UserRepository::new()
        .find_user_by_username(username)
        .await?
        .filter(|user| user.deleted_at.is_none())
    else {
        return Ok(None);
    };
    let identity_id = ensure_identity_for_user(identities, &user.id, &user.username, now).await?;
    Ok(Some((identity_id, user.username)))
}

#[cfg(feature = "webauthn")]
pub(crate) struct GrimoireRegistrationAccounts<'a> {
    pub identities: &'a dyn IdentityStore,
}

#[cfg(feature = "webauthn")]
#[async_trait::async_trait]
impl haruspex::registration::RegistrationAccounts for GrimoireRegistrationAccounts<'_> {
    fn new_identity(&self, username: &str, now: i64) -> Identity {
        let mut user_id = Uuid::new_v4().simple().to_string();
        user_id.truncate(16);
        identity_for_user(&user_id, username, now)
    }

    async fn username_exists(
        &self,
        username: &str,
    ) -> Result<bool, haruspex::registration::RegistrationError> {
        crate::users::repository::UserRepository::new()
            .find_user_by_username(username)
            .await
            .map(|user| user.is_some())
            .map_err(|error| {
                haruspex::registration::RegistrationError::AccountLookup(error.to_string())
            })
    }

    async fn account_for_identity(
        &self,
        identity_id: Uuid,
        _now: i64,
    ) -> Result<Option<Identity>, haruspex::registration::RegistrationError> {
        let Some(mut identity) = self.identities.get_identity(identity_id).await? else {
            return Ok(None);
        };
        if identity.deleted_at.is_some() {
            return Ok(None);
        }
        let Some(user_id) = identity
            .metadata
            .as_ref()
            .and_then(|metadata| metadata.get("grimoire_user_id"))
            .and_then(serde_json::Value::as_str)
        else {
            return Ok(None);
        };
        let user = crate::users::repository::UserRepository::new()
            .find_user_by_id(user_id)
            .await
            .map_err(|error| {
                haruspex::registration::RegistrationError::AccountLookup(error.to_string())
            })?;
        let Some(user) = user.filter(|user| user.deleted_at.is_none()) else {
            return Ok(None);
        };
        if identity_id_for_existing_user(&user.id) != identity_id {
            return Err(haruspex::registration::RegistrationError::AccountLookup(
                "account identity does not match the current ID mapping".to_string(),
            ));
        }
        identity.username = Some(user.username);
        Ok(Some(identity))
    }
}

#[cfg(feature = "webauthn")]
#[async_trait::async_trait]
impl haruspex::registration::completion::RegistrationAccountCompletion
    for GrimoireRegistrationAccounts<'_>
{
    async fn complete_account(
        &self,
        pending: &haruspex::registration::completion::PendingRegistration,
        invite: Option<&haruspex::invite::InviteCode>,
    ) -> Result<Option<serde_json::Value>, haruspex::registration::RegistrationError> {
        use crate::users::{repository::UserRepository, AuthError, UserRole};
        use haruspex::acl::Role;
        use haruspex::registration::RegistrationError;

        let identity = self
            .identities
            .get_identity(pending.credential.identity_id)
            .await?
            .filter(|identity| identity.deleted_at.is_none())
            .ok_or(RegistrationError::InvalidCompletion)?;
        let linked_user_id = identity
            .metadata
            .as_ref()
            .and_then(|metadata| metadata.get("grimoire_user_id"))
            .and_then(serde_json::Value::as_str);
        let user_id = match linked_user_id {
            Some(user_id) => user_id.to_string(),
            None if !pending.is_account_link => pending.credential.identity_id.simple().to_string(),
            None => return Err(RegistrationError::InvalidCompletion),
        };
        if pending.is_account_link
            && identity_id_for_existing_user(&user_id) != pending.credential.identity_id
        {
            return Err(RegistrationError::InvalidCompletion);
        }
        let repository = UserRepository::new();
        let user = if pending.is_account_link {
            repository
                .find_user_by_id(&user_id)
                .await
                .map_err(|error| RegistrationError::AccountLookup(error.to_string()))?
                .ok_or(RegistrationError::InvalidCompletion)?
        } else {
            haruspex::registration::validate_username(&pending.username)?;
            let role = match invite
                .map(|invite| invite.grants_role)
                .unwrap_or(Role::Member)
            {
                Role::Viewer => UserRole::Viewer,
                Role::Member => UserRole::Member,
                Role::Admin => UserRole::Admin,
                Role::Root => return Err(RegistrationError::InvalidInvite),
            };
            let user = repository
                .create_registration_user(
                    &user_id,
                    &pending.username,
                    role,
                    pending.credential.created_at,
                )
                .await
                .map_err(|error| match error {
                    AuthError::UserAlreadyExists { .. } => RegistrationError::UsernameExists,
                    error => RegistrationError::AccountLookup(error.to_string()),
                })?;
            if user.role != role {
                return Err(RegistrationError::AccountLookup(
                    "registration account role changed before completion".to_string(),
                ));
            }
            user
        };
        if user.deleted_at.is_some() || user.username != pending.username {
            return Err(RegistrationError::InvalidCompletion);
        }
        let mut metadata = identity.metadata.unwrap_or_else(|| serde_json::json!({}));
        metadata
            .as_object_mut()
            .ok_or_else(|| {
                RegistrationError::AccountLookup(
                    "registration identity metadata is not an object".to_string(),
                )
            })?
            .insert("grimoire_user_id".to_string(), serde_json::json!(user.id));
        Ok(Some(metadata))
    }
}

/// resolve a haruspex identity id back to the grimoire user id it belongs
/// to, via the `grimoire_user_id` metadata field set by
/// `ensure_identity_for_user` or registration completion. during registration
/// preparation this may name a reserved user that does not exist yet.
pub(crate) async fn grimoire_user_id_for_identity(
    identities: &dyn IdentityStore,
    identity_id: Uuid,
) -> Result<Option<String>, StoreError> {
    let identity = identities.get_identity(identity_id).await?;
    Ok(identity.and_then(|identity| grimoire_user_id_from_identity(&identity).map(str::to_string)))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(feature = "webauthn")]
    use haruspex::credential::Credential;
    use haruspex::credential::CredentialStore;
    #[cfg(feature = "webauthn")]
    use haruspex::registration::RegistrationAccounts;

    #[tokio::test]
    async fn checked_identity_id_rejects_foreign_or_missing_metadata_without_writing() {
        let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
        haruspex::sqlite::migrate(&pool).await.unwrap();
        let identities = haruspex::identity::sqlite::SqliteIdentityStore::new(pool);
        let id = identity_id_for_existing_user("account");
        assert_eq!(
            checked_identity_id_for_user(&identities, "account")
                .await
                .unwrap(),
            id
        );
        for metadata in [None, Some(serde_json::json!({"grimoire_user_id": "other"}))] {
            let mut identity = identity_for_user("account", "alice", 100);
            identity.metadata = metadata;
            identities.upsert_identity(identity.clone()).await.unwrap();
            assert!(matches!(
                checked_identity_id_for_user(&identities, "account").await,
                Err(StoreError::Conflict(_))
            ));
            assert_eq!(identities.get_identity(id).await.unwrap(), Some(identity));
        }
        let mut identity = identity_for_user("account", "alice", 100);
        identity.deleted_at = Some(101);
        identities.upsert_identity(identity).await.unwrap();
        assert_eq!(
            checked_identity_id_for_user(&identities, "account")
                .await
                .unwrap(),
            id
        );
    }

    #[tokio::test]
    async fn ensure_preserves_metadata_and_rejects_deleted_or_unmapped_identities() {
        let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
        haruspex::sqlite::migrate(&pool).await.unwrap();
        let identities = haruspex::identity::sqlite::SqliteIdentityStore::new(pool);
        let user_id = "account";
        let id = ensure_identity_for_user(&identities, user_id, "alice", 100)
            .await
            .unwrap();
        let mut existing = identities.get_identity(id).await.unwrap().unwrap();
        existing.metadata = Some(serde_json::json!({
            "grimoire_user_id": user_id,
            "extra": {"keep": true}
        }));
        identities.upsert_identity(existing.clone()).await.unwrap();

        ensure_identity_for_user(&identities, user_id, "renamed", 200)
            .await
            .unwrap();
        let renamed = identities.get_identity(id).await.unwrap().unwrap();
        assert_eq!(renamed.username.as_deref(), Some("renamed"));
        assert_eq!(renamed.metadata, existing.metadata);
        assert_eq!(renamed.created_at, 100);

        let mut deleted = renamed.clone();
        deleted.deleted_at = Some(201);
        identities.upsert_identity(deleted.clone()).await.unwrap();
        assert!(
            ensure_identity_for_user(&identities, user_id, "renamed", 202)
                .await
                .is_err()
        );
        assert_eq!(identities.get_identity(id).await.unwrap(), Some(deleted));

        for metadata in [None, Some(serde_json::json!({"grimoire_user_id": "other"}))] {
            let mut unmapped = renamed.clone();
            unmapped.metadata = metadata;
            identities.upsert_identity(unmapped.clone()).await.unwrap();
            assert!(
                ensure_identity_for_user(&identities, user_id, "renamed", 203)
                    .await
                    .is_err()
            );
            assert_eq!(identities.get_identity(id).await.unwrap(), Some(unmapped));
        }
    }

    #[tokio::test]
    async fn ensure_rejects_a_non_derived_mapping_without_creating_a_second_identity() {
        let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
        haruspex::sqlite::migrate(&pool).await.unwrap();
        let identities = haruspex::identity::sqlite::SqliteIdentityStore::new(pool);
        let mut existing = identity_for_user("account", "alice", 100);
        existing.id = Uuid::new_v4();
        existing.username = None;
        existing.deleted_at = Some(101);
        identities.upsert_identity(existing.clone()).await.unwrap();

        assert!(matches!(
            ensure_identity_for_user(&identities, "account", "bob", 102).await,
            Err(StoreError::Conflict(_))
        ));
        assert!(identities
            .get_identity(identity_id_for_existing_user("account"))
            .await
            .unwrap()
            .is_none());
        assert_eq!(
            identities.get_identity(existing.id).await.unwrap(),
            Some(existing.clone())
        );

        let derived = identity_for_user("account", "alice", 100);
        identities.upsert_identity(derived.clone()).await.unwrap();
        assert!(matches!(
            ensure_identity_for_user(&identities, "account", "bob", 103).await,
            Err(StoreError::Conflict(_))
        ));
        assert_eq!(
            identities.get_identity(derived.id).await.unwrap(),
            Some(derived)
        );
        assert_eq!(
            identities.get_identity(existing.id).await.unwrap(),
            Some(existing)
        );
    }

    #[tokio::test]
    #[cfg(feature = "webauthn")]
    async fn prepared_registration_keeps_credentials_on_the_legacy_bridge_identity() {
        let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
        haruspex::sqlite::migrate(&pool).await.unwrap();
        let identities = haruspex::identity::sqlite::SqliteIdentityStore::new(pool.clone());
        let credentials = haruspex::credential::sqlite::SqliteCredentialStore::new(pool);
        let accounts = GrimoireRegistrationAccounts {
            identities: &identities,
        };
        let prepared = accounts.new_identity("alice", 100);
        let identity_id = prepared.id;
        let user_id = prepared.metadata.as_ref().unwrap()["grimoire_user_id"]
            .as_str()
            .unwrap()
            .to_string();
        identities.upsert_identity(prepared).await.unwrap();
        let saved = credentials
            .add_credential(Credential {
                id: String::new(),
                identity_id,
                credential_id: b"passkey".to_vec(),
                credential_data: serde_json::json!({"opaque": true}),
                name: None,
                created_at: 101,
                last_used_at: None,
                deleted_at: None,
            })
            .await
            .unwrap();
        let resolved = ensure_identity_for_user(&identities, &user_id, "alice", 102)
            .await
            .unwrap();
        assert_eq!(
            credentials.list_for_identity(resolved).await.unwrap(),
            vec![saved]
        );
        assert_eq!(
            grimoire_user_id_for_identity(&identities, resolved)
                .await
                .unwrap(),
            Some(user_id)
        );
    }

    #[tokio::test]
    #[cfg(feature = "webauthn")]
    async fn account_link_completion_rejects_changed_account_mapping() {
        use haruspex::registration::completion::{
            PendingRegistration, RegistrationAccountCompletion,
        };
        use haruspex::registration::RegistrationError;

        let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
        haruspex::sqlite::migrate(&pool).await.unwrap();
        let identities = haruspex::identity::sqlite::SqliteIdentityStore::new(pool);
        let mut identity = identity_for_user("original", "alice", 100);
        identity.metadata = Some(serde_json::json!({"grimoire_user_id": "different"}));
        let identity_id = identity.id;
        identities.upsert_identity(identity).await.unwrap();
        let pending = PendingRegistration {
            nonce: "nonce".into(),
            origin: "https://localhost".into(),
            response: serde_json::json!("signed"),
            node_id: None,
            credential: Credential {
                id: String::new(),
                identity_id,
                credential_id: b"passkey".to_vec(),
                credential_data: serde_json::json!({}),
                name: None,
                created_at: 101,
                last_used_at: None,
                deleted_at: None,
            },
            username: "alice".into(),
            is_account_link: true,
            invite_code: None,
            expires_at: 200,
        };
        let accounts = GrimoireRegistrationAccounts {
            identities: &identities,
        };
        assert!(matches!(
            accounts.complete_account(&pending, None).await,
            Err(RegistrationError::InvalidCompletion)
        ));
    }
}
