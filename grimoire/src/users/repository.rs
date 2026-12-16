//! User repository for database operations
//!
//! accounts, roles, api keys, devices, credentials and invites all live in
//! haruspex; this module adapts them to grimoire's user types. only the rows
//! that other grimoire tables keep about a user (favorites, play history and
//! so on) are cleaned up here.

use crate::database;
use crate::users::accounts::{
    account_store, account_store_for, from_haruspex_role, identity_id_for_user, to_haruspex_role,
    user_from_account, user_id_for_identity, ACCOUNT_GRANTED_BY,
};
use crate::users::models::*;
use haruspex::account::sqlite::SqliteAccountStore;
use haruspex::account::{
    Account, AccountManagementError, AccountQuery, AccountStore, ManagedAccountStore,
};
use haruspex::error::StoreError;
use haruspex::identity::DeviceManagementStore;
use haruspex::identity::IdentityStore;
use haruspex::invite::InviteCode as HaruspexInviteCode;
use haruspex::invite::InviteCodeType as HaruspexInviteCodeType;
use haruspex::invite::InviteManagementError;
use haruspex::invite::InviteManagementStore;
use haruspex::invite::InviteStore;
use haruspex::invite::ManagedInviteStore;
use haruspex::invite::NewInvite;
use time::OffsetDateTime;
use uuid::Uuid;

/// open haruspex's identity store, the same way every other haruspex-
/// backed store in this crate reports a connection failure.
async fn identity_store() -> AuthResult<haruspex::identity::sqlite::SqliteIdentityStore> {
    let pool = database::connect_haruspex().await?;
    Ok(haruspex::identity::sqlite::SqliteIdentityStore::new(pool))
}

/// haruspex's device rows don't track a separate creation timestamp -
/// `last_seen_at` is the closest available value, and is exact for a
/// freshly-added device (it only drifts from the true creation time once
/// the device is touched again).
fn device_to_peer_node(device: haruspex::identity::DeviceNode, user_id: &str) -> UserPeerNode {
    UserPeerNode {
        user_id: user_id.to_string(),
        node_id: device.node_id,
        instance_name: device.instance_name,
        metadata: None,
        created_at: device.last_seen_at,
        last_seen_at: Some(device.last_seen_at),
        deleted_at: device.deleted_at,
    }
}

/// open haruspex's invite store, the same way every other haruspex-backed
/// store in this crate reports a connection failure.
async fn invite_store() -> AuthResult<haruspex::invite::sqlite::SqliteInviteStore> {
    let pool = database::connect_haruspex().await?;
    Ok(haruspex::invite::sqlite::SqliteInviteStore::new(pool))
}

async fn managed_invites(
) -> Result<haruspex::invite::sqlite::SqliteInviteStore, InviteManagementError> {
    let pool = database::connect_haruspex().await.map_err(|error| {
        InviteManagementError::Store(StoreError::Conflict(format!(
            "failed to open the invite store: {error}"
        )))
    })?;
    Ok(haruspex::invite::sqlite::SqliteInviteStore::new(pool))
}

/// the actor of a checked invite operation, or "not authorized" when the
/// user id is not an account id at all.
fn invite_actor_id(user_id: &str) -> Result<Uuid, InviteManagementError> {
    identity_id_for_user(user_id).ok_or(InviteManagementError::NotAuthorized)
}

fn invite_target_id(user_id: &str) -> Result<Uuid, InviteManagementError> {
    identity_id_for_user(user_id).ok_or(InviteManagementError::AccountNotFound)
}

fn to_haruspex_invite_type(code_type: InviteCodeType) -> HaruspexInviteCodeType {
    match code_type {
        InviteCodeType::Invite => HaruspexInviteCodeType::Invite,
        InviteCodeType::AccountLink => HaruspexInviteCodeType::AccountLink,
    }
}

fn from_haruspex_invite_type(code_type: HaruspexInviteCodeType) -> InviteCodeType {
    match code_type {
        HaruspexInviteCodeType::Invite => InviteCodeType::Invite,
        HaruspexInviteCodeType::AccountLink => InviteCodeType::AccountLink,
    }
}

/// translate a haruspex invite code back to grimoire's wire shape.
/// `used_by` and `link_for_user_id` are identity ids, which are also user ids.
fn to_grimoire_invite_code(invite: HaruspexInviteCode) -> InviteCode {
    InviteCode {
        id: invite.id.to_string(),
        code: invite.code,
        created_at: invite.created_at,
        used_at: invite.used_at,
        used_by_id: invite.used_by.map(user_id_for_identity),
        is_active: invite.is_active,
        code_type: from_haruspex_invite_type(invite.code_type),
        link_for_user_id: invite.link_for_user_id.map(user_id_for_identity),
        link_expires_at: invite.link_expires_at,
        grants_role: from_haruspex_role(invite.grants_role),
        max_uses: invite.max_uses,
        use_count: invite.use_count,
    }
}

/// the identity id for a user id; a value that is not an id can only be a
/// user that does not exist.
fn require_identity_id(user_id: &str) -> AuthResult<Uuid> {
    identity_id_for_user(user_id).ok_or(AuthError::UserNotFound)
}

/// an account's own `NotFound` means the user does not exist; a conflict
/// means the username is taken.
fn account_error(error: StoreError, username: &str) -> AuthError {
    match error {
        StoreError::NotFound => AuthError::UserNotFound,
        StoreError::Conflict(_) => AuthError::UserAlreadyExists {
            username: username.to_string(),
        },
        error => error.into(),
    }
}

/// the actor of a checked operation, or "not authorized" when the user id is
/// not an account id at all.
fn actor_id(user_id: &str) -> Result<Uuid, AccountManagementError> {
    identity_id_for_user(user_id).ok_or(AccountManagementError::NotAuthorized)
}

fn target_id(user_id: &str) -> Result<Uuid, AccountManagementError> {
    identity_id_for_user(user_id).ok_or(AccountManagementError::NotFound)
}

async fn managed_accounts() -> Result<SqliteAccountStore, AccountManagementError> {
    database::connect_haruspex()
        .await
        .map(account_store_for)
        .map_err(|error| {
            AccountManagementError::Store(StoreError::Conflict(format!(
                "failed to open the account store: {error}"
            )))
        })
}

fn account_query(params: &UserQueryParams) -> AccountQuery {
    AccountQuery {
        username_contains: params.username.clone(),
        role: params.role.map(to_haruspex_role),
        include_deleted: params.include_deleted.unwrap_or(false),
        limit: params.limit,
        offset: params.offset,
    }
}

/// Repository for user-related database operations
pub(crate) struct UserRepository;

impl UserRepository {
    /// Create a new user repository instance
    pub fn new() -> Self {
        Self
    }

    /// create a regular account with no requesting user (setup, an approved
    /// knock, the cli). never root.
    pub async fn create_account(
        &self,
        username: &str,
        role: UserRole,
    ) -> Result<User, AccountManagementError> {
        let now = OffsetDateTime::now_utc().unix_timestamp();
        let account = managed_accounts()
            .await?
            .create_account(username, to_haruspex_role(role), now)
            .await?;
        Ok(user_from_account(account))
    }

    /// create an account from an invite code and spend the code, together.
    pub async fn register_with_invite(
        &self,
        code: &str,
        username: &str,
    ) -> Result<User, InviteManagementError> {
        let now = OffsetDateTime::now_utc().unix_timestamp();
        let account = managed_invites()
            .await?
            .register_with_invite(code, username, now)
            .await?;
        Ok(user_from_account(account))
    }

    /// Find a user by ID
    pub async fn find_user_by_id(&self, user_id: &str) -> AuthResult<Option<User>> {
        let Some(identity_id) = identity_id_for_user(user_id) else {
            return Ok(None);
        };
        Ok(account_store()
            .await?
            .get(identity_id)
            .await?
            .map(user_from_account))
    }

    pub async fn find_active_user_by_id(&self, user_id: &str) -> AuthResult<Option<User>> {
        Ok(self
            .find_user_by_id(user_id)
            .await?
            .filter(|user| user.deleted_at.is_none()))
    }

    /// Find a user by username
    pub async fn find_user_by_username(&self, username: &str) -> AuthResult<Option<User>> {
        Ok(account_store()
            .await?
            .find_by_username(username)
            .await?
            .map(user_from_account))
    }

    /// Find a user by API key
    ///
    /// api keys live in haruspex's own `api_keyz` table
    /// (`identity::api_key::validate_api_key`), keyed by identity id.
    pub async fn find_user_by_api_key(&self, api_key: &str) -> AuthResult<Option<User>> {
        let identities = identity_store().await?;
        let identity =
            match haruspex::identity::api_key::validate_api_key(&identities, api_key).await? {
                Some(identity) => identity,
                None => return Ok(None),
            };

        Ok(self
            .find_active_user_by_id(&user_id_for_identity(identity.id))
            .await?
            .map(|user| User {
                api_key: Some(api_key.to_string()),
                ..user
            }))
    }

    /// Find the first root user (oldest by created_at)
    pub async fn find_first_root_user(&self) -> AuthResult<Option<User>> {
        Ok(account_store()
            .await?
            .first_root()
            .await?
            .map(user_from_account))
    }

    /// create the instance root during setup. repeating it with the same
    /// username returns the existing root.
    pub async fn bootstrap_root(&self, username: &str) -> Result<User, AccountManagementError> {
        let now = OffsetDateTime::now_utc().unix_timestamp();
        let account = managed_accounts()
            .await?
            .bootstrap_root(username, now)
            .await?;
        Ok(user_from_account(account))
    }

    /// admins only.
    pub async fn set_role_as(
        &self,
        actor: &str,
        target: &str,
        role: UserRole,
    ) -> Result<User, AccountManagementError> {
        let account = managed_accounts()
            .await?
            .set_role_as(actor_id(actor)?, target_id(target)?, to_haruspex_role(role))
            .await?;
        Ok(user_from_account(account))
    }

    /// an account renames itself.
    pub async fn rename_self(
        &self,
        actor: &str,
        username: &str,
    ) -> Result<User, AccountManagementError> {
        let account = managed_accounts()
            .await?
            .rename_self(actor_id(actor)?, username)
            .await?;
        Ok(user_from_account(account))
    }

    async fn prepare_api_key_user(
        &self,
        user_id: &str,
    ) -> AuthResult<(User, haruspex::identity::sqlite::SqliteIdentityStore, Uuid)> {
        let user = self
            .find_active_user_by_id(user_id)
            .await?
            .ok_or(AuthError::UserNotFound)?;
        Ok((user, identity_store().await?, require_identity_id(user_id)?))
    }

    /// issue a new key, replacing any existing key.
    pub async fn generate_api_key(&self, user_id: &str) -> AuthResult<User> {
        let (user, identities, identity_id) = self.prepare_api_key_user(user_id).await?;
        let key = haruspex::identity::api_key::issue_api_key(&identities, identity_id).await?;
        Ok(User {
            api_key: Some(key),
            ..user
        })
    }

    /// revoke a key without returning it.
    pub async fn revoke_api_key(&self, user_id: &str) -> AuthResult<User> {
        let (user, identities, identity_id) = self.prepare_api_key_user(user_id).await?;
        haruspex::identity::api_key::revoke_api_key(&identities, identity_id).await?;
        Ok(User {
            api_key: None,
            ..user
        })
    }

    /// whether an active account currently has a key issued.
    pub async fn has_api_key(&self, user_id: &str) -> AuthResult<bool> {
        let Some(user) = self.find_active_user_by_id(user_id).await? else {
            return Ok(false);
        };
        let identity_id = require_identity_id(&user.id)?;
        Ok(identity_store().await?.has_api_key(identity_id).await?)
    }

    /// issue an api key only when the identity does not already have one.
    pub async fn ensure_api_key(&self, user: User) -> AuthResult<(User, bool)> {
        let identities = identity_store().await?;
        let identity_id = require_identity_id(&user.id)?;
        let Some(key) =
            haruspex::identity::api_key::ensure_api_key(&identities, identity_id).await?
        else {
            return Ok((
                User {
                    api_key: None,
                    ..user
                },
                false,
            ));
        };
        Ok((
            User {
                api_key: Some(key),
                ..user
            },
            true,
        ))
    }

    /// an account may soft-delete itself; admins may soft-delete any account.
    /// its devices, credentials and api key stop working while it is deleted
    /// and work again when it is restored.
    pub async fn delete_user_as(
        &self,
        actor: &str,
        target: &str,
    ) -> Result<(), AccountManagementError> {
        let now = OffsetDateTime::now_utc().unix_timestamp();
        managed_accounts()
            .await?
            .delete_as(actor_id(actor)?, target_id(target)?, now)
            .await?;
        Ok(())
    }

    /// admins only.
    pub async fn list_users_as(
        &self,
        actor: &str,
        params: &UserQueryParams,
    ) -> Result<Vec<User>, AccountManagementError> {
        let accounts = managed_accounts()
            .await?
            .list_as(actor_id(actor)?, &account_query(params))
            .await?;
        Ok(accounts.into_iter().map(user_from_account).collect())
    }

    /// List users with pagination and filtering, for internal callers that
    /// are not acting for a user.
    pub async fn list_users(&self, params: &UserQueryParams) -> AuthResult<Vec<User>> {
        let accounts = account_store().await?.list(&account_query(params)).await?;
        Ok(accounts.into_iter().map(user_from_account).collect())
    }

    /// admins create one invite per supplied code, all or none. `codes` are
    /// generated by the caller (see `wordlist::generate_codes`).
    pub async fn create_invites_as(
        &self,
        actor: &str,
        request: &CreateInviteCodeRequest,
        codes: &[String],
    ) -> Result<Vec<InviteCode>, InviteManagementError> {
        let now = OffsetDateTime::now_utc().unix_timestamp();
        let link_for_user_id = request
            .link_for_user_id
            .as_deref()
            .map(|user_id| invite_target_id(user_id))
            .transpose()?;
        let invite = NewInvite {
            code_type: to_haruspex_invite_type(request.code_type.unwrap_or_default()),
            grants_role: to_haruspex_role(request.grants_role.unwrap_or(UserRole::Member)),
            link_for_user_id,
            expires_hours: request.expires_hours.map(i64::from),
            max_uses: request.max_uses.unwrap_or(1),
        };
        let created = managed_invites()
            .await?
            .create_as(invite_actor_id(actor)?, &invite, codes, now)
            .await?;
        Ok(created.into_iter().map(to_grimoire_invite_code).collect())
    }

    /// an account's own one-hour account-link code.
    pub async fn create_self_link(
        &self,
        actor: &str,
        code: &str,
    ) -> Result<InviteCode, InviteManagementError> {
        let now = OffsetDateTime::now_utc().unix_timestamp();
        let created = managed_invites()
            .await?
            .create_self_link(invite_actor_id(actor)?, code, now)
            .await?;
        Ok(to_grimoire_invite_code(created))
    }

    /// a one-hour account-link code for setup flows that have no actor.
    pub async fn create_link_for_setup(
        &self,
        target: &str,
        code: &str,
    ) -> Result<InviteCode, InviteManagementError> {
        let now = OffsetDateTime::now_utc().unix_timestamp();
        let created = managed_invites()
            .await?
            .create_link_for_setup(invite_target_id(target)?, code, now)
            .await?;
        Ok(to_grimoire_invite_code(created))
    }

    /// a player-pairing code; possession of the displayed code is the
    /// authorization.
    pub async fn create_pairing_code(
        &self,
        grants_role: UserRole,
        max_uses: i64,
        code: &str,
    ) -> Result<InviteCode, InviteManagementError> {
        let now = OffsetDateTime::now_utc().unix_timestamp();
        let created = managed_invites()
            .await?
            .create_pairing_code(to_haruspex_role(grants_role), max_uses, code, now)
            .await?;
        Ok(to_grimoire_invite_code(created))
    }

    /// Find an invite code by code string
    pub async fn find_invite_code(&self, code: &str) -> AuthResult<Option<InviteCode>> {
        Ok(invite_store()
            .await?
            .find_by_code(code)
            .await?
            .map(to_grimoire_invite_code))
    }

    /// Mark an invite code as used
    pub async fn use_invite_code(&self, code: &str, used_by_id: &str) -> AuthResult<()> {
        self.find_active_user_by_id(used_by_id)
            .await?
            .ok_or(AuthError::UserNotFound)?;
        let now = OffsetDateTime::now_utc().unix_timestamp();
        invite_store()
            .await?
            .redeem(code, require_identity_id(used_by_id)?, now)
            .await?;
        Ok(())
    }

    pub async fn redeem_account_link(
        &self,
        code: &str,
        user_id: &str,
        node_id: Option<&str>,
    ) -> AuthResult<()> {
        let store = invite_store().await?;
        let invite = store
            .find_by_code(code)
            .await?
            .ok_or(AuthError::InvalidInviteCode)?;
        let identity_id = invite
            .link_for_user_id
            .filter(|_| invite.is_account_link())
            .ok_or(AuthError::InvalidInviteCode)?;
        if identity_id_for_user(user_id) != Some(identity_id) {
            return Err(AuthError::InvalidInviteCode);
        }
        let now = OffsetDateTime::now_utc().unix_timestamp();
        store
            .redeem_account_link(
                code,
                identity_id,
                node_id.map(|node_id| haruspex::identity::DeviceNode {
                    identity_id,
                    node_id: node_id.to_string(),
                    instance_name: None,
                    created_at: now,
                    last_seen_at: now,
                    deleted_at: None,
                }),
                now,
            )
            .await
            .map_err(|error| match error {
                haruspex::error::StoreError::Conflict(reason) => {
                    AuthError::AccountLinkConflict { reason }
                }
                error => error.into(),
            })?;
        Ok(())
    }

    /// List invite codes with filtering. admins only.
    pub async fn list_invite_codes_as(
        &self,
        actor: &str,
        active_only: bool,
    ) -> Result<Vec<InviteCode>, InviteManagementError> {
        let invites = managed_invites()
            .await?
            .list_as(invite_actor_id(actor)?, active_only)
            .await?;
        Ok(invites.into_iter().map(to_grimoire_invite_code).collect())
    }

    /// Deactivate an invite code. admins only.
    pub async fn deactivate_invite_code_as(
        &self,
        actor: &str,
        code: &str,
    ) -> Result<(), InviteManagementError> {
        managed_invites()
            .await?
            .deactivate_as(invite_actor_id(actor)?, code)
            .await
    }

    /// Deactivate an account-link invite code that belongs to a specific user.
    /// used for self-service revocation - only deactivates if link_for_user_id matches.
    pub async fn deactivate_own_invite_code(&self, code: &str, user_id: &str) -> AuthResult<bool> {
        let store = invite_store().await?;

        let invite = match store.find_by_code(code).await? {
            Some(invite) => invite,
            None => return Ok(false),
        };
        if !invite.is_active {
            return Ok(false);
        }
        let identity_id = match invite.link_for_user_id {
            Some(identity_id) if identity_id_for_user(user_id) == Some(identity_id) => identity_id,
            _ => return Ok(false),
        };
        Ok(store.deactivate_for_identity(code, identity_id).await?)
    }

    /// List active account-link codes belonging to a specific user.
    pub async fn list_own_invite_codes(&self, user_id: &str) -> AuthResult<Vec<InviteCode>> {
        let target_identity = require_identity_id(user_id)?;
        Ok(invite_store()
            .await?
            .list_account_links(target_identity)
            .await?
            .into_iter()
            .map(to_grimoire_invite_code)
            .collect())
    }

    /// Deactivate all active invite codes that haven't been used. admins only.
    pub async fn deactivate_all_unused_invites_as(
        &self,
        actor: &str,
    ) -> Result<u64, InviteManagementError> {
        managed_invites()
            .await?
            .deactivate_all_unused_as(invite_actor_id(actor)?)
            .await
    }

    /// Update the role granted by an invite code. admins only.
    pub async fn update_invite_role_as(
        &self,
        actor: &str,
        code: &str,
        role: UserRole,
    ) -> Result<(), InviteManagementError> {
        managed_invites()
            .await?
            .update_role_as(invite_actor_id(actor)?, code, to_haruspex_role(role))
            .await?;
        Ok(())
    }

    // ========================================================================
    // Federation / P2P methods
    // ========================================================================

    /// Find a user by their haruspex (Supabase) user ID
    pub async fn find_user_by_haruspex_id(
        &self,
        haruspex_user_id: &str,
    ) -> AuthResult<Option<User>> {
        Ok(self
            .find_user_by_haruspex_id_include_deleted(haruspex_user_id)
            .await?
            .filter(|user| user.deleted_at.is_none()))
    }

    /// Find a user by haruspex_user_id, including soft-deleted users
    pub async fn find_user_by_haruspex_id_include_deleted(
        &self,
        haruspex_user_id: &str,
    ) -> AuthResult<Option<User>> {
        Ok(account_store()
            .await?
            .find_by_metadata_text("haruspex_user_id", haruspex_user_id)
            .await?
            .map(user_from_account))
    }

    /// restore a soft-deleted account without an actor. only for internal
    /// flows (a federated sync restoring its own user); requests go through
    /// `restore_user_as`.
    pub async fn restore_user(&self, user_id: &str) -> AuthResult<User> {
        let account = account_store()
            .await?
            .set_deleted_at(require_identity_id(user_id)?, None)
            .await
            .map_err(|error| account_error(error, ""))?;
        Ok(user_from_account(account))
    }

    /// Restore a soft-deleted user (clear its deletion). admins only.
    ///
    /// restoring the account makes its active devices usable again.
    pub async fn restore_user_as(
        &self,
        actor: &str,
        target: &str,
    ) -> Result<User, AccountManagementError> {
        let account = managed_accounts()
            .await?
            .restore_as(actor_id(actor)?, target_id(target)?)
            .await?;
        Ok(user_from_account(account))
    }

    /// the checks for permanently deleting `target` (admin, not oneself, not
    /// root), without deleting anything.
    pub async fn check_hard_delete_as(
        &self,
        actor: &str,
        target: &str,
    ) -> Result<User, AccountManagementError> {
        let account = managed_accounts()
            .await?
            .check_hard_delete_as(actor_id(actor)?, target_id(target)?)
            .await?;
        Ok(user_from_account(account))
    }

    /// permanently delete an account, preserving nullable play history.
    /// the app rows and the identity are removed by separate transactions;
    /// a failure after the first commits requires reconciliation.
    pub async fn hard_delete_user(&self, user_id: &str) -> AuthResult<()> {
        let identity_id = require_identity_id(user_id)?;
        let pool = database::connect().await?;
        let mut tx = pool.begin().await?;

        // null out nullable references to preserve history rows
        sqlx::query!(
            "UPDATE media_eventz SET user_id = NULL WHERE user_id = ?",
            user_id
        )
        .execute(&mut *tx)
        .await?;

        sqlx::query!(
            "UPDATE play_eventz SET user_id = NULL WHERE user_id = ?",
            user_id
        )
        .execute(&mut *tx)
        .await?;

        sqlx::query!(
            "UPDATE music_play_eventz SET user_id = NULL WHERE user_id = ?",
            user_id
        )
        .execute(&mut *tx)
        .await?;

        sqlx::query!(
            "UPDATE feed_eventz SET updated_by_user_id = NULL WHERE updated_by_user_id = ?",
            user_id
        )
        .execute(&mut *tx)
        .await?;

        // delete rows whose required reference points at this user
        sqlx::query!(
            "DELETE FROM feed_eventz WHERE created_by_user_id = ?",
            user_id
        )
        .execute(&mut *tx)
        .await?;

        // nothing cascades from the account any more. boxed: a large future
        // here would grow every admin dispatch caller's stack in debug builds.
        Box::pin(delete_account_owned_rows(&mut tx, user_id)).await?;

        tx.commit().await?;

        // the identity, its devices, credentials, api key and grants.
        identity_store()
            .await?
            .hard_delete_identity(identity_id)
            .await?;

        Ok(())
    }

    /// Find a user by their iroh peer node_id.
    ///
    /// the node id must map to an active (non-soft-deleted) device whose
    /// identity is an active account.
    pub async fn find_user_by_node_id(&self, node_id: &str) -> AuthResult<Option<User>> {
        let identities = identity_store().await?;

        let Some(identity) =
            haruspex::identity::lookup::active_identity_for_device(&identities, node_id).await?
        else {
            return Ok(None);
        };
        self.find_active_user_by_id(&user_id_for_identity(identity.id))
            .await
    }

    pub async fn peer_node_is_registered(&self, node_id: &str) -> AuthResult<bool> {
        Ok(identity_store()
            .await?
            .resolve_device(node_id)
            .await?
            .is_some())
    }

    /// Create a user with haruspex identity (for federation sync)
    pub async fn create_federated_user(
        &self,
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
            role: to_haruspex_role(role),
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

    /// Update a federated user's profile (username and avatar)
    pub async fn update_federated_user_profile(
        &self,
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

    /// Add or update a peer node_id for a user.
    ///
    /// device state lives in haruspex's own database, keyed by identity id,
    /// which is also the user id.
    pub async fn upsert_peer_node(
        &self,
        user_id: &str,
        node_id: &str,
        instance_name: Option<&str>,
    ) -> AuthResult<UserPeerNode> {
        self.find_active_user_by_id(user_id)
            .await?
            .ok_or(AuthError::UserNotFound)?;
        let identity_id = require_identity_id(user_id)?;
        let now = OffsetDateTime::now_utc().unix_timestamp();

        let device = identity_store()
            .await?
            .add_device(haruspex::identity::DeviceNode {
                identity_id,
                node_id: node_id.to_string(),
                instance_name: instance_name.map(str::to_string),
                created_at: now,
                last_seen_at: now,
                deleted_at: None,
            })
            .await?;

        Ok(device_to_peer_node(device, user_id))
    }

    /// Get peer nodes for a user.
    ///
    /// `include_deleted = true` returns soft-deleted rows alongside
    /// active ones (used by the admin ui's "show deleted" toggle).
    pub async fn get_user_peer_nodes(
        &self,
        user_id: &str,
        include_deleted: bool,
    ) -> AuthResult<Vec<UserPeerNode>> {
        let Some(identity_id) = identity_id_for_user(user_id) else {
            return Ok(Vec::new());
        };
        let devices = identity_store()
            .await?
            .devices_for_identity(identity_id)
            .await?;

        Ok(devices
            .into_iter()
            .filter(|d| include_deleted || d.deleted_at.is_none())
            .map(|d| device_to_peer_node(d, user_id))
            .collect())
    }

    /// Soft-delete a peer node (sets `deleted_at`).
    ///
    /// the node id stays reserved (haruspex's global unique index on
    /// `device_nodez.node_id` covers soft-deleted rows too). use
    /// `restore_peer_node` to bring it back, or `hard_delete_peer_node`
    /// for permanent removal (currently only available via cli).
    ///
    /// a no-op if `node_id` isn't currently registered to `user_id`.
    pub async fn remove_peer_node(&self, user_id: &str, node_id: &str) -> AuthResult<()> {
        let Some(identity_id) = identity_id_for_user(user_id) else {
            return Ok(());
        };
        let now = OffsetDateTime::now_utc().unix_timestamp();
        identity_store()
            .await?
            .remove_owned_device(identity_id, node_id, now)
            .await?;
        Ok(())
    }

    /// Restore a soft-deleted peer node (clears `deleted_at`), preserving
    /// its existing `instance_name`/`last_seen_at`. a no-op if `node_id`
    /// isn't currently registered to `user_id`.
    pub async fn restore_peer_node(&self, user_id: &str, node_id: &str) -> AuthResult<()> {
        let Some(identity_id) = identity_id_for_user(user_id) else {
            return Ok(());
        };
        identity_store()
            .await?
            .restore_owned_device(identity_id, node_id)
            .await?;
        Ok(())
    }

    /// Permanently delete a peer node row (hard delete).
    ///
    /// reserved for cleanup tooling — the normal admin ui uses
    /// `remove_peer_node` (soft) so the node_id stays reserved and the
    /// row remains visible behind the "show deleted" toggle.
    pub async fn hard_delete_peer_node(&self, user_id: &str, node_id: &str) -> AuthResult<()> {
        let Some(identity_id) = identity_id_for_user(user_id) else {
            return Ok(());
        };
        identity_store()
            .await?
            .hard_delete_owned_device(identity_id, node_id)
            .await?;
        Ok(())
    }

    /// Permanently delete every peer-node row for the given node id,
    /// regardless of user ownership. returns rows deleted.
    pub async fn hard_delete_peer_node_by_node_id(&self, node_id: &str) -> AuthResult<u64> {
        Ok(identity_store()
            .await?
            .hard_delete_device_by_node(node_id)
            .await?)
    }

    /// Move a peer-node mapping to a different user and clear any
    /// soft-delete marker on that peer row.
    pub async fn reassign_peer_node_user(&self, node_id: &str, user_id: &str) -> AuthResult<()> {
        self.find_active_user_by_id(user_id)
            .await?
            .ok_or(AuthError::UserNotFound)?;
        let identity_id = require_identity_id(user_id)?;

        match identity_store()
            .await?
            .force_reassign_device(node_id, identity_id)
            .await
        {
            Ok(()) => Ok(()),
            Err(haruspex::error::StoreError::NotFound) => Err(AuthError::UserNotFound),
            Err(e) => Err(e.into()),
        }
    }

    /// Update last_seen_at for a peer node (for tracking active connections).
    /// no-op for soft-deleted rows.
    pub async fn touch_peer_node(&self, node_id: &str) -> AuthResult<()> {
        let now = OffsetDateTime::now_utc().unix_timestamp();
        identity_store()
            .await?
            .touch_active_device(node_id, now)
            .await?;
        Ok(())
    }

    /// Get all peer nodes across all users with username info.
    ///
    /// `include_deleted = true` includes soft-deleted peer rows AND
    /// peer rows whose owning user has been soft-deleted. active peers under
    /// active users are always included.
    ///
    /// `IdentityStore` only exposes devices scoped to one identity at a
    /// time, so this composes the listing by walking every user and
    /// resolving their devices in turn, rather than a single join -
    /// fine for an admin listing, not a hot path.
    pub async fn get_all_peer_nodes(
        &self,
        include_deleted: bool,
    ) -> AuthResult<Vec<PeerNodeWithUser>> {
        let identities = identity_store().await?;
        let users = self
            .list_users(&UserQueryParams {
                include_deleted: Some(true),
                limit: None,
                offset: None,
                ..Default::default()
            })
            .await?;

        let mut result = Vec::new();
        for user in users {
            let identity_id = require_identity_id(&user.id)?;
            for device in identities.devices_for_identity(identity_id).await? {
                let active = device.deleted_at.is_none() && user.deleted_at.is_none();
                if !include_deleted && !active {
                    continue;
                }
                result.push(PeerNodeWithUser {
                    user_id: user.id.clone(),
                    node_id: device.node_id,
                    instance_name: device.instance_name,
                    created_at: device.last_seen_at,
                    last_seen_at: Some(device.last_seen_at),
                    username: user.username.clone(),
                    role: user.role.to_string(),
                    deleted_at: device.deleted_at,
                    user_deleted_at: user.deleted_at,
                });
            }
        }

        result.sort_by_key(|p| std::cmp::Reverse(p.created_at));
        Ok(result)
    }

    /// Check if any active peer nodes exist (efficient existence check).
    /// soft-deleted peer rows and peers under soft-deleted users do not
    /// count.
    pub async fn has_peer_nodes(&self) -> AuthResult<bool> {
        let identities = identity_store().await?;
        let users = self
            .list_users(&UserQueryParams {
                limit: None,
                offset: None,
                ..Default::default()
            })
            .await?;

        for user in users {
            let identity_id = require_identity_id(&user.id)?;
            let devices = identities.devices_for_identity(identity_id).await?;
            if devices.iter().any(|d| d.deleted_at.is_none()) {
                return Ok(true);
            }
        }

        Ok(false)
    }
}

impl Default for UserRepository {
    fn default() -> Self {
        Self::new()
    }
}

/// remove the rows that used to cascade from the account. playback sessions go
/// last because feed events reference them (and cascade from them).
async fn delete_account_owned_rows(
    tx: &mut sqlx::SqliteConnection,
    user_id: &str,
) -> sqlx::Result<()> {
    sqlx::query!("DELETE FROM user_favoritez WHERE user_id = ?", user_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query!("DELETE FROM user_ratingz WHERE user_id = ?", user_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query!("DELETE FROM listen_sessionz WHERE user_id = ?", user_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query!("DELETE FROM playback_progressz WHERE user_id = ?", user_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query!("DELETE FROM playback_sessionz WHERE user_id = ?", user_id)
        .execute(&mut *tx)
        .await?;
    Ok(())
}
