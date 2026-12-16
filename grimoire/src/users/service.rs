//! User service for business logic and coordination
//!
//! This module provides high-level user services that handle business logic,
//! validation, and coordination between different components of the user system.

use crate::response::GrimoireResponse;
use crate::users::models::*;
use crate::users::repository::UserRepository;
use crate::users::respond::Respond;
use crate::wordlist::generate_codes;
use haruspex::account::AccountManagementError;
use haruspex::error::StoreError;
use haruspex::invite::code::CodeStyle;
use haruspex::invite::InviteManagementError;

/// the account a public invite code produced or linked
pub struct RedeemedInvite {
    pub user: User,
    /// `true` when the code linked a device to an existing account
    pub account_link: bool,
}

/// Service for user-related business operations
pub struct UserService {
    repository: UserRepository,
}

impl UserService {
    /// Create a new user service instance
    pub fn new() -> Self {
        Self {
            repository: UserRepository::new(),
        }
    }

    /// Bootstrap the initial root user during setup
    ///
    /// This bypasses the normal permission check that prevents creating root users
    /// through registration. Only use this during initial setup when no root user exists.
    /// If the root user already exists with the expected username, returns that user.
    pub async fn bootstrap_root_user(&self, username: &str) -> GrimoireResponse<User> {
        self.repository
            .bootstrap_root(username)
            .await
            .respond("Root user ready")
    }

    /// Register a new user with optional invite code validation
    ///
    /// If invite code is an account-link code, returns the existing user
    /// instead of creating a new one. This allows adding new auth methods
    /// (like passkeys) to existing accounts.
    pub async fn register_user(&self, request: &CreateUserRequest) -> GrimoireResponse<User> {
        match &request.invite_code {
            // the code's role applies, and creating the account and spending
            // the code happen in one transaction
            Some(code) => self
                .repository
                .redeem_code(code, Some(&request.username), None)
                .await
                .map(|(user, _)| user)
                .respond("User registered successfully"),
            None => self
                .repository
                .create_account(
                    &request.username,
                    request.role.unwrap_or_else(super::default_role),
                )
                .await
                .respond("User registered successfully"),
        }
    }

    /// redeem a public invite code. an account-link code returns the account
    /// it links (and links `node_id` as a device); any other code creates an
    /// account named `username` with the code's role. a `node_id` that cannot
    /// be linked to a new account does not fail the registration.
    pub async fn redeem_invite(
        &self,
        code: &str,
        username: Option<&str>,
        node_id: Option<&str>,
    ) -> GrimoireResponse<RedeemedInvite> {
        self.repository
            .redeem_code(code, username, node_id)
            .await
            .map(|(user, account_link)| RedeemedInvite { user, account_link })
            .respond_with(|redeemed| {
                if redeemed.account_link {
                    "logged in via account-link code".to_string()
                } else {
                    "user created successfully".to_string()
                }
            })
    }

    /// Get user by ID
    pub async fn get_user(&self, user_id: &str) -> GrimoireResponse<User> {
        match self.repository.find_user_by_id(user_id).await {
            Ok(Some(user)) => GrimoireResponse::success("User found", user),
            Ok(None) => {
                GrimoireResponse::failure("User not found", vec![AuthError::UserNotFound.into()])
            }
            Err(err) => GrimoireResponse::failure("Failed to get user", vec![err.into()]),
        }
    }

    /// resolve an active account for an existing authenticated session.
    pub async fn get_active_user(&self, user_id: &str) -> GrimoireResponse<User> {
        match self.repository.find_active_user_by_id(user_id).await {
            Ok(Some(user)) => GrimoireResponse::success("user found", user),
            Ok(None) => {
                GrimoireResponse::failure("user not found", vec![AuthError::UserNotFound.into()])
            }
            Err(err) => GrimoireResponse::failure("failed to get active user", vec![err.into()]),
        }
    }

    /// Get first root user (oldest created)
    ///
    /// Used by CLI/Tauri for service operations that require a real user.
    pub async fn get_first_root_user(&self) -> GrimoireResponse<User> {
        match self.repository.find_first_root_user().await {
            Ok(Some(user)) => GrimoireResponse::success("Root user found", user),
            Ok(None) => GrimoireResponse::failure(
                "No root user exists",
                vec![AuthError::UserNotFound.into()],
            ),
            Err(err) => GrimoireResponse::failure("Failed to get root user", vec![err.into()]),
        }
    }

    /// Get user by username
    pub async fn get_user_by_username(&self, username: &str) -> GrimoireResponse<User> {
        match self.repository.find_user_by_username(username).await {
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

    /// Get user by API key (for authentication)
    pub async fn get_user_by_api_key(&self, api_key: &str) -> GrimoireResponse<User> {
        match self.repository.find_user_by_api_key(api_key).await {
            Ok(Some(user)) => GrimoireResponse::success("User found", user),
            Ok(None) => {
                GrimoireResponse::failure("User not found", vec![AuthError::InvalidApiKey.into()])
            }
            Err(err) => GrimoireResponse::failure("Failed to get user", vec![err.into()]),
        }
    }

    /// Update user account
    pub async fn update_user(
        &self,
        user_id: &str,
        request: &UpdateUserRequest,
        requesting_user: &User,
    ) -> GrimoireResponse<User> {
        match request.role {
            Some(role) => {
                self.repository
                    .set_role_as(&requesting_user.id, user_id, role)
                    .await
            }
            None => self.repository.find_user_by_id(user_id).await.map_or_else(
                |error| {
                    Err(AccountManagementError::Store(StoreError::Conflict(
                        error.to_string(),
                    )))
                },
                |user| user.ok_or(AccountManagementError::NotFound),
            ),
        }
        .respond("User updated successfully")
    }

    /// Delete user account (soft delete)
    pub async fn delete_user(&self, user_id: &str, requesting_user: &User) -> GrimoireResponse<()> {
        self.repository
            .delete_user_as(&requesting_user.id, user_id)
            .await
            .respond("User deleted successfully")
    }

    /// Restore a soft-deleted user. only admins may call this.
    /// restoring the identity makes its active devices usable again.
    pub async fn restore_user(
        &self,
        user_id: &str,
        requesting_user: &User,
    ) -> GrimoireResponse<User> {
        self.repository
            .restore_user_as(&requesting_user.id, user_id)
            .await
            .respond("User restored")
    }

    /// permanently delete a user account ("delete forever"). admin only,
    /// never oneself and never a root account.
    pub async fn hard_delete_user(
        &self,
        user_id: &str,
        requesting_user: &User,
    ) -> GrimoireResponse<()> {
        if let Err(error) = self
            .repository
            .check_hard_delete_as(&requesting_user.id, user_id)
            .await
        {
            return Err::<(), _>(error).respond("");
        }
        match self.repository.hard_delete_user(user_id).await {
            Ok(_) => GrimoireResponse::success("user permanently deleted", ()),
            Err(err) => GrimoireResponse::failure("failed to hard-delete user", vec![err.into()]),
        }
    }

    /// Generate and set a secure API key for a user
    ///
    /// Returns the user with the newly generated API key
    pub async fn generate_api_key(&self, user_id: &str) -> GrimoireResponse<User> {
        self.repository
            .generate_api_key(user_id)
            .await
            .respond("API key generated successfully")
    }

    /// Revoke (clear) a user's API key
    pub async fn revoke_api_key(&self, user_id: &str) -> GrimoireResponse<User> {
        self.repository
            .revoke_api_key(user_id)
            .await
            .respond("API key revoked successfully")
    }

    /// check whether an account has an active API key.
    pub async fn api_key_status(&self, user_id: &str) -> GrimoireResponse<ApiKeyStatusResponse> {
        self.repository
            .api_key_status(user_id)
            .await
            .map(|has_api_key| ApiKeyStatusResponse {
                has_api_key,
                api_key_preview: None,
            })
            .respond("api key status retrieved")
    }

    /// ensure a user has an API key, generating one if missing.
    ///
    /// only a newly issued key is returned; an existing key is not exposed.
    ///
    /// Used during federation sync to ensure federated users can authenticate
    /// for P2P api requests.
    pub async fn ensure_api_key(&self, user: User) -> GrimoireResponse<User> {
        self.repository
            .ensure_api_key(user)
            .await
            .respond_with(|(_, issued)| {
                if *issued {
                    "api key generated for federated user".to_string()
                } else {
                    "user already has api key".to_string()
                }
            })
            .map(|(user, _)| user)
    }

    /// List users with pagination and filtering
    pub async fn list_users(
        &self,
        params: &UserQueryParams,
        requesting_user: &User,
    ) -> GrimoireResponse<Vec<User>> {
        self.repository
            .list_users_as(&requesting_user.id, params)
            .await
            .respond_with(|users| format!("Found {} user(s)", users.len()))
    }

    /// Generate and create invite codes
    pub async fn generate_invite_codes(
        &self,
        request: &CreateInviteCodeRequest,
        count: u32,
        word_count: usize,
        requesting_user: &User,
    ) -> GrimoireResponse<Vec<InviteCode>> {
        let codes = match generate_codes(CodeStyle::Words(word_count), count) {
            GrimoireResponse {
                data: Some(codes), ..
            } => codes,
            failed => {
                return GrimoireResponse::failure("Failed to generate invite code", failed.errors);
            }
        };
        self.repository
            .create_invites_as(&requesting_user.id, request, &codes)
            .await
            .respond_with(|invites| format!("Generated {} invite code(s)", invites.len()))
    }

    /// generate a real grimoire invite code for player pairing (rathole's
    /// tty player, and eventually cenotaph's browser player). pairing has no
    /// requesting user: the pairing flow itself (physical/network access to
    /// the player's displayed pin/QR) is the authorization boundary, the same
    /// local trust model CLI's `allow_peer` already relies on. uses a short
    /// numeric code (phone keypad friendly) and needs no wordlist.
    ///
    /// `max_uses`: `<= 0` means unlimited redemptions while the code stays
    /// active; `1` (or any positive n) caps total redemptions at that count.
    pub async fn create_player_pairing_code(
        &self,
        grants_role: UserRole,
        max_uses: i64,
        digits: usize,
    ) -> GrimoireResponse<InviteCode> {
        let code = haruspex::invite::code::generate_numeric_code(digits);
        self.repository
            .create_pairing_code(grants_role, max_uses, &code)
            .await
            .respond("player pairing code generated")
    }

    /// update the current user's own username
    ///
    /// validates uniqueness and format. any authenticated user can call this for themselves.
    pub async fn update_username(
        &self,
        user_id: &str,
        new_username: &str,
    ) -> GrimoireResponse<WhoAmIResponse> {
        self.repository
            .rename_self(user_id, new_username)
            .await
            .map(|user| WhoAmIResponse {
                user_id: user.id,
                username: user.username,
                role: user.role.to_string(),
            })
            .respond("username updated")
    }

    /// generate a short-lived account-link code for the caller's own account
    ///
    /// any authenticated user can generate these to link a new passkey/device.
    /// expires in 1 hour.
    pub async fn generate_self_account_link(
        &self,
        user_id: &str,
    ) -> GrimoireResponse<SelfAccountLinkResponse> {
        let code = match generate_codes(CodeStyle::Words(4), 1) {
            GrimoireResponse {
                data: Some(mut codes),
                ..
            } if !codes.is_empty() => codes.remove(0),
            failed => return GrimoireResponse::failure("failed to generate code", failed.errors),
        };
        self.repository
            .create_self_link(user_id, &code)
            .await
            .map(|invite| SelfAccountLinkResponse {
                code,
                expires_at: invite.link_expires_at.unwrap_or(0),
            })
            .respond("account-link code generated")
    }

    /// list the caller's own active account-link invite codes
    pub async fn list_own_invite_codes(&self, user_id: &str) -> GrimoireResponse<Vec<InviteCode>> {
        self.repository
            .list_own_invite_codes(user_id)
            .await
            .respond("ok")
    }

    /// revoke one of the caller's own account-link invite codes
    pub async fn revoke_own_invite_code(&self, code: &str, user_id: &str) -> GrimoireResponse<()> {
        self.repository
            .deactivate_own_invite_code(code, user_id)
            .await
            .respond("invite code revoked")
    }

    /// Check an invite code and return its data if valid (public version)
    ///
    /// This allows callers to inspect the invite code type before registration.
    /// Useful for determining if this is an account-link code.
    pub async fn check_invite_code(&self, code: &str) -> GrimoireResponse<InviteCode> {
        self.repository
            .check_invite(code)
            .await
            .respond("Invite code is valid")
    }

    /// Mark an invite code as used by a specific user
    ///
    /// used when redeeming codes outside the normal user registration flow;
    /// an account-link code is redeemed for the user it links.
    pub async fn mark_invite_used(&self, code: &str, used_by_id: &str) -> GrimoireResponse<()> {
        let redeemed = match self.repository.check_invite(code).await {
            Ok(invite) if invite.is_account_link_code() => self
                .repository
                .redeem_link(code, used_by_id, None)
                .await
                .map(|_| ()),
            Ok(_) | Err(InviteManagementError::Unavailable(_)) => {
                self.repository.use_invite_code(code, used_by_id).await
            }
            Err(error) => Err(error),
        };
        redeemed.respond("invite code marked as used")
    }

    /// redeem an account-link code. callers must authenticate any supplied peer.
    pub async fn redeem_account_link(
        &self,
        code: &str,
        user_id: &str,
        node_id: Option<&str>,
    ) -> GrimoireResponse<User> {
        self.repository
            .redeem_link(code, user_id, node_id)
            .await
            .respond("account linked successfully")
    }

    /// Create an account-link invite code for a user (internal use only)
    ///
    /// This bypasses the normal admin authorization check and is meant for
    /// tauri setup flow where we need to create an invite code for the first
    /// admin user to authenticate the main window.
    ///
    /// WARNING: Only use this for trusted internal flows like tauri setup.
    pub async fn create_account_link_code_internal(
        &self,
        user_id: &str,
    ) -> GrimoireResponse<InviteCode> {
        let code = match generate_codes(CodeStyle::Words(3), 1) {
            GrimoireResponse {
                data: Some(mut codes),
                ..
            } if !codes.is_empty() => codes.remove(0),
            failed => {
                return GrimoireResponse::failure("failed to generate invite code", failed.errors)
            }
        };
        self.repository
            .create_link_for_setup(user_id, &code)
            .await
            .respond("account-link invite code created")
    }

    /// List invite codes
    pub async fn list_invite_codes(
        &self,
        active_only: bool,
        requesting_user: &User,
    ) -> GrimoireResponse<Vec<InviteCode>> {
        self.repository
            .list_invite_codes_as(&requesting_user.id, active_only)
            .await
            .respond_with(|codes| format!("Found {} invite code(s)", codes.len()))
    }

    /// Deactivate an invite code
    pub async fn deactivate_invite_code(
        &self,
        code: &str,
        requesting_user: &User,
    ) -> GrimoireResponse<()> {
        self.repository
            .deactivate_invite_code_as(&requesting_user.id, code)
            .await
            .respond("Invite code deactivated successfully")
    }

    /// Deactivate all active invite codes that haven't been used
    pub async fn deactivate_all_active_invites(
        &self,
        requesting_user: &User,
    ) -> GrimoireResponse<u64> {
        self.repository
            .deactivate_all_unused_invites_as(&requesting_user.id)
            .await
            .respond_with(|count| format!("{count} invite code(s) deactivated"))
    }

    /// Update the role granted by an active invite code
    pub async fn update_invite_role(
        &self,
        code: &str,
        role: UserRole,
        requesting_user: &User,
    ) -> GrimoireResponse<()> {
        self.repository
            .update_invite_role_as(&requesting_user.id, code, role)
            .await
            .respond("Invite code role updated successfully")
    }

    // ========================================================================
    // Federation / P2P methods
    // ========================================================================

    /// Find a user by their haruspex (Supabase) user ID
    pub async fn get_user_by_haruspex_id(&self, haruspex_user_id: &str) -> GrimoireResponse<User> {
        match self
            .repository
            .find_user_by_haruspex_id(haruspex_user_id)
            .await
        {
            Ok(Some(user)) => GrimoireResponse::success("User found", user),
            Ok(None) => {
                GrimoireResponse::failure("User not found", vec![AuthError::UserNotFound.into()])
            }
            Err(err) => GrimoireResponse::failure("Failed to find user", vec![err.into()]),
        }
    }

    /// Find a user by their iroh peer node_id
    pub async fn get_user_by_node_id(&self, node_id: &str) -> GrimoireResponse<User> {
        match self.repository.find_user_by_node_id(node_id).await {
            Ok(Some(user)) => GrimoireResponse::success("User found", user),
            Ok(None) => GrimoireResponse::failure(
                "User not found for node_id",
                vec![AuthError::UserNotFound.into()],
            ),
            Err(err) => GrimoireResponse::failure("Failed to find user", vec![err.into()]),
        }
    }

    /// Create or update a federated user from haruspex sync
    ///
    /// If a user with the haruspex_user_id already exists, updates their profile.
    /// If a deleted user with haruspex_user_id exists, restores them.
    /// A username already in use is a conflict, not proof of identity.
    /// Otherwise creates a new user.
    pub async fn sync_federated_user(
        &self,
        username: &str,
        haruspex_user_id: &str,
        role: UserRole,
        avatar_url: Option<&str>,
    ) -> GrimoireResponse<User> {
        // helper to ensure API key exists before returning
        let ensure_key = |user: User| async move { self.ensure_api_key(user).await };

        // first check if user already exists by haruspex_user_id (active users only)
        let existing = match self
            .repository
            .find_user_by_haruspex_id(haruspex_user_id)
            .await
        {
            Ok(user) => user,
            Err(error) => {
                return GrimoireResponse::failure(
                    "failed to find federated user",
                    vec![error.into()],
                );
            }
        };
        if let Some(existing) = existing {
            // user exists - update their profile (username and avatar)
            match self
                .repository
                .update_federated_user_profile(&existing.id, username, avatar_url)
                .await
            {
                Ok(user) => return ensure_key(user).await,
                Err(err) => {
                    return GrimoireResponse::failure(
                        "failed to update federated user",
                        vec![err.into()],
                    )
                }
            }
        }

        // check if there's a deleted user with this haruspex_user_id - restore them
        let deleted = match self
            .repository
            .find_user_by_haruspex_id_include_deleted(haruspex_user_id)
            .await
        {
            Ok(user) => user,
            Err(error) => {
                return GrimoireResponse::failure(
                    "failed to find federated user",
                    vec![error.into()],
                );
            }
        };
        if let Some(deleted) = deleted {
            // found a deleted user - restore them
            if deleted.deleted_at.is_some() {
                match self.repository.restore_user(&deleted.id).await {
                    Ok(_) => {
                        // now update their profile
                        match self
                            .repository
                            .update_federated_user_profile(&deleted.id, username, avatar_url)
                            .await
                        {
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

        // check if user exists by username
        match self.repository.find_user_by_username(username).await {
            Ok(Some(_)) => GrimoireResponse::failure(
                "username already exists; identity was not linked",
                vec![AuthError::UserAlreadyExists {
                    username: username.to_string(),
                }
                .into()],
            ),
            Ok(None) => {
                // create new user
                match self
                    .repository
                    .create_federated_user(username, haruspex_user_id, role, avatar_url)
                    .await
                {
                    Ok(user) => ensure_key(user).await,
                    Err(err) => GrimoireResponse::failure(
                        "failed to create federated user",
                        vec![err.into()],
                    ),
                }
            }
            Err(err) => {
                GrimoireResponse::failure("failed to check existing user", vec![err.into()])
            }
        }
    }

    /// Add or update a peer node_id for a user
    pub async fn upsert_peer_node(
        &self,
        user_id: &str,
        node_id: &str,
        instance_name: Option<&str>,
    ) -> GrimoireResponse<UserPeerNode> {
        self.repository
            .upsert_peer_node(user_id, node_id, instance_name)
            .await
            .respond("Peer node upserted")
    }

    /// admin assignment of a peer node to a user; never the root user
    pub async fn assign_peer_node(
        &self,
        user_id: &str,
        node_id: &str,
        instance_name: Option<&str>,
    ) -> GrimoireResponse<UserPeerNode> {
        self.repository
            .assign_peer_node(user_id, node_id, instance_name)
            .await
            .respond("Peer node assigned")
    }

    /// allow a peer node: link it to `user_id`, or to the user that already
    /// holds it, or to a new user. returns the user and whether it was created.
    pub async fn allow_peer_node(
        &self,
        node_id: &str,
        user_id: Option<&str>,
        username: Option<&str>,
        role: UserRole,
    ) -> GrimoireResponse<(User, bool)> {
        self.repository
            .allow_peer_node(node_id, user_id, username, role)
            .await
            .respond("peer node linked")
    }

    /// Get peer nodes for a user. when `include_deleted` is true, soft-
    /// deleted peer rows are included alongside active ones.
    pub async fn get_user_peer_nodes(
        &self,
        user_id: &str,
        include_deleted: bool,
    ) -> GrimoireResponse<Vec<UserPeerNode>> {
        self.repository
            .get_user_peer_nodes(user_id, include_deleted)
            .await
            .respond("Peer nodes retrieved")
    }

    /// Soft-delete a peer node (sets `deleted_at`). the row stays in the
    /// table so its node_id is reserved; future handshakes from this
    /// node_id will land in the knock queue and surface as "from deleted
    /// device" until restored.
    pub async fn remove_peer_node(&self, user_id: &str, node_id: &str) -> GrimoireResponse<()> {
        self.repository
            .remove_peer_node(user_id, node_id)
            .await
            .respond("Peer node removed")
    }

    /// Restore a soft-deleted peer node.
    pub async fn restore_peer_node(&self, user_id: &str, node_id: &str) -> GrimoireResponse<()> {
        self.repository
            .restore_peer_node(user_id, node_id)
            .await
            .respond("Peer node restored")
    }

    /// Permanently delete a peer node row (hard DELETE). reserved for
    /// cli cleanup tooling.
    pub async fn hard_delete_peer_node(
        &self,
        user_id: &str,
        node_id: &str,
    ) -> GrimoireResponse<()> {
        self.repository
            .hard_delete_peer_node(user_id, node_id)
            .await
            .respond("Peer node hard-deleted")
    }

    /// Permanently delete peer rows by node id across all user
    /// associations. returns rows deleted.
    pub async fn hard_delete_peer_node_by_node_id(&self, node_id: &str) -> GrimoireResponse<u64> {
        self.repository
            .hard_delete_peer_node_by_node_id(node_id)
            .await
            .respond("Peer node hard-deleted")
    }

    /// Move a peer-node association to a different user and clear any
    /// soft-delete state on the peer row.
    pub async fn reassign_peer_node_user(
        &self,
        node_id: &str,
        user_id: &str,
    ) -> GrimoireResponse<()> {
        self.repository
            .reassign_peer_node_user(node_id, user_id)
            .await
            .respond("Peer node reassigned")
    }

    /// Update last_seen_at for a peer node (called on P2P connection)
    pub async fn touch_peer_node(&self, node_id: &str) -> GrimoireResponse<()> {
        self.repository
            .touch_peer_node(node_id)
            .await
            .respond("Peer node touched")
    }

    /// Get all peer nodes across all users. when `include_deleted` is
    /// true, soft-deleted peer rows and peers under soft-deleted users
    /// are included.
    pub async fn get_all_peer_nodes(
        &self,
        include_deleted: bool,
    ) -> GrimoireResponse<Vec<PeerNodeWithUser>> {
        self.repository
            .get_all_peer_nodes(include_deleted)
            .await
            .respond("Peer nodes retrieved")
    }

    /// Check if any peer nodes exist
    pub async fn has_peer_nodes(&self) -> bool {
        self.repository.has_peer_nodes().await.unwrap_or(false)
    }

    /// Get user by haruspex_user_id
    pub async fn get_by_haruspex_user_id(&self, haruspex_user_id: &str) -> GrimoireResponse<User> {
        match self
            .repository
            .find_user_by_haruspex_id(haruspex_user_id)
            .await
        {
            Ok(Some(user)) => GrimoireResponse::success("User found", user),
            Ok(None) => {
                GrimoireResponse::failure("User not found", vec![AuthError::UserNotFound.into()])
            }
            Err(err) => GrimoireResponse::failure("Failed to find user", vec![err.into()]),
        }
    }

    /// Get user by peer node_id
    pub async fn get_user_by_peer_node_id(&self, node_id: &str) -> GrimoireResponse<User> {
        match self.repository.find_user_by_node_id(node_id).await {
            Ok(Some(user)) => GrimoireResponse::success("User found", user),
            Ok(None) => GrimoireResponse::failure(
                "User not found for node_id",
                vec![AuthError::UserNotFound.into()],
            ),
            Err(err) => GrimoireResponse::failure("Failed to find user", vec![err.into()]),
        }
    }

    /// Add or update a peer node_id for a user (for P2P authentication)
    pub async fn add_peer_node(
        &self,
        user_id: &str,
        node_id: &str,
        instance_name: Option<&str>,
    ) -> GrimoireResponse<UserPeerNode> {
        self.upsert_peer_node(user_id, node_id, instance_name).await
    }
}

impl Default for UserService {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_service_creation() {
        let _ = UserService::new();
        // Basic smoke test that service can be created
    }
}
