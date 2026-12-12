// CUTOVER(0.2.0): this bridge exists because grimoire and haruspex use different user id types; can be deleted once grimoire adopts haruspex identity ids directly

//! translates between grimoire's own user id representation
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
use haruspex::stores::IdentityStore;
use uuid::Uuid;

/// namespace used to derive a stable haruspex identity id from a grimoire
/// user id. arbitrary but fixed - the same grimoire user id always derives
/// the same identity id.
const GRIMOIRE_USER_NAMESPACE: Uuid = Uuid::from_bytes([
    0x9a, 0x1e, 0x3b, 0x77, 0x0c, 0x0a, 0x4b, 0x63, 0x9a, 0x6e, 0x0e, 0x9f, 0x0b, 0x1d, 0x2a, 0x5c,
]);

/// deterministically derive a haruspex identity id for an existing grimoire
/// user. pure and side-effect free - safe to call for read-only lookups
/// even if no identity row has been created for this user yet (a store
/// query against a nonexistent identity id just returns nothing).
pub(crate) fn identity_id_for_existing_user(user_id: &str) -> Uuid {
    Uuid::new_v5(&GRIMOIRE_USER_NAMESPACE, user_id.as_bytes())
}

/// ensure a haruspex identity exists (with current username and the
/// `grimoire_user_id` metadata link) for an already-existing grimoire user,
/// returning its identity id. call this whenever the grimoire user is known
/// up front (account-link registration, targeted login).
pub(crate) async fn ensure_identity_for_user(
    identities: &dyn IdentityStore,
    user_id: &str,
    username: &str,
    now: i64,
) -> Result<Uuid, StoreError> {
    let identity = identity_for_user(user_id, username, now);
    let id = identity.id;
    identities.upsert_identity(identity).await?;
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
pub(crate) struct GrimoireRegistrationAccounts<'a> {
    pub identities: &'a dyn IdentityStore,
}

#[cfg(feature = "webauthn")]
#[async_trait::async_trait]
impl haruspex::onboarding::RegistrationAccounts for GrimoireRegistrationAccounts<'_> {
    async fn username_exists(
        &self,
        username: &str,
    ) -> Result<bool, haruspex::onboarding::RegistrationError> {
        crate::users::repository::UserRepository::new()
            .find_user_by_username(username)
            .await
            .map(|user| user.is_some())
            .map_err(|error| {
                haruspex::onboarding::RegistrationError::AccountLookup(error.to_string())
            })
    }

    async fn account_for_identity(
        &self,
        identity_id: Uuid,
        now: i64,
    ) -> Result<Option<Identity>, haruspex::onboarding::RegistrationError> {
        let Some(user_id) = grimoire_user_id_for_identity(self.identities, identity_id).await?
        else {
            return Ok(None);
        };
        let user = crate::users::repository::UserRepository::new()
            .find_user_by_id(&user_id)
            .await
            .map_err(|error| {
                haruspex::onboarding::RegistrationError::AccountLookup(error.to_string())
            })?;
        Ok(user.map(|user| identity_for_user(&user.id, &user.username, now)))
    }
}

/// record the grimoire user id on a pending haruspex identity now that the
/// grimoire user row exists.
/// preserves the identity's existing username/created_at.
pub(crate) async fn link_identity_to_grimoire_user(
    identities: &dyn IdentityStore,
    identity_id: Uuid,
    user_id: &str,
) -> Result<(), StoreError> {
    let existing = identities.get_identity(identity_id).await?;
    let (username, created_at) = match existing {
        Some(identity) => (identity.username, identity.created_at),
        None => (None, time::OffsetDateTime::now_utc().unix_timestamp()),
    };
    identities
        .upsert_identity(Identity {
            id: identity_id,
            username,
            created_at,
            metadata: Some(serde_json::json!({ "grimoire_user_id": user_id })),
            deleted_at: None,
        })
        .await?;
    Ok(())
}

/// resolve a haruspex identity id back to the grimoire user id it belongs
/// to, via the `grimoire_user_id` metadata field set by
/// `ensure_identity_for_user`/`link_identity_to_grimoire_user`. `None` means
/// the identity exists but was never linked to a grimoire user (should not
/// happen for identities created through the webauthn ceremony handlers).
pub(crate) async fn grimoire_user_id_for_identity(
    identities: &dyn IdentityStore,
    identity_id: Uuid,
) -> Result<Option<String>, StoreError> {
    let identity = identities.get_identity(identity_id).await?;
    Ok(identity.and_then(|identity| {
        identity
            .metadata
            .as_ref()
            .and_then(|metadata| metadata.get("grimoire_user_id"))
            .and_then(|value| value.as_str())
            .map(str::to_string)
    }))
}
