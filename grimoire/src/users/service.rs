//! User service for business logic and coordination
//!
//! This module provides high-level user services that handle business logic,
//! validation, and coordination between different components of the user system.

use crate::response::GrimoireResponse;
use crate::response::Respond;
use crate::users::models::*;
use crate::users::repository::UserRepository;
use crate::wordlist::generate_codes;
use haruspex::invite::code::CodeStyle;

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

    /// remove everything grimoire holds about an account, then the account:
    /// the erase step of a hard delete whose checks already passed.
    pub async fn erase_user(&self, user_id: &str) -> Result<(), AuthError> {
        self.repository.hard_delete_user(user_id).await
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

    // ========================================================================
    // Federation / P2P methods
    // ========================================================================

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
