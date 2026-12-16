//! User service for business logic and coordination
//!
//! This module provides high-level user services that handle business logic,
//! validation, and coordination between different components of the user system.

use crate::response::GrimoireResponse;
use crate::users::models::*;
use crate::users::repository::UserRepository;
use crate::wordlist::generate_codes;
use haruspex::account::AccountManagementError;
use haruspex::device::DeviceManagementError;
use haruspex::error::StoreError;
use haruspex::invite::code::CodeStyle;
use haruspex::invite::InviteManagementError;
use time::OffsetDateTime;

/// map a haruspex device refusal onto grimoire's response.
fn device_failure<T>(error: DeviceManagementError, fallback: &str) -> GrimoireResponse<T> {
    use crate::error::ErrorDetail;
    let (message, detail): (&str, ErrorDetail) = match error {
        DeviceManagementError::AccountNotFound => (fallback, AuthError::UserNotFound.into()),
        DeviceManagementError::AccountDeleted => (
            "cannot assign peers to a deleted user",
            ErrorDetail::new(
                "bad_request",
                "deleted user",
                "cannot assign peers to a deleted user",
            ),
        ),
        DeviceManagementError::RootProtected => (
            "cannot assign peers to the root user",
            ErrorDetail::new(
                "bad_request",
                "root user",
                "cannot assign peers to the root user",
            ),
        ),
        DeviceManagementError::RootNotGrantable => (
            "cannot allow peer with root role",
            AuthError::InsufficientPermissions.into(),
        ),
        DeviceManagementError::InvalidNodeId => (
            "invalid node_id: expected 64 hex characters",
            ErrorDetail::new(
                "bad_request",
                "invalid node_id",
                "a node id is 64 hexadecimal characters",
            ),
        ),
        DeviceManagementError::DeviceNotFound => (
            "peer node not found",
            ErrorDetail::new("not_found", "not found", "no peer node with that node id"),
        ),
        DeviceManagementError::NodeAlreadyRegistered => (
            "peer node already registered",
            ErrorDetail::new(
                "peer_node_already_registered",
                "peer node already registered",
                "restore or repair the existing peer association",
            ),
        ),
        DeviceManagementError::Account(error) => {
            return account_registration_failure(error, "");
        }
        DeviceManagementError::Store(error) => (fallback, error.into()),
    };
    GrimoireResponse::failure(message, vec![detail])
}

/// why registering an account failed, as the response clients already see.
fn account_registration_failure<T>(
    error: AccountManagementError,
    username: &str,
) -> GrimoireResponse<T> {
    match error {
        AccountManagementError::UsernameTaken => GrimoireResponse::failure(
            "Username already exists",
            vec![AuthError::UserAlreadyExists {
                username: username.to_string(),
            }
            .into()],
        ),
        AccountManagementError::InvalidUsername(invalid) => GrimoireResponse::failure(
            "Failed to register user",
            vec![AuthError::InvalidUsername {
                reason: invalid.reason.to_string(),
            }
            .into()],
        ),
        AccountManagementError::RootNotGrantable => GrimoireResponse::failure(
            "cannot register users with root role",
            vec![AuthError::InsufficientPermissions.into()],
        ),
        other => account_failure(other, "Failed to create user", username),
    }
}

/// why registering with an invite code failed.
fn registration_failure<T>(
    error: InviteManagementError,
    code: &str,
    username: &str,
) -> GrimoireResponse<T> {
    let detail: AuthError = match error {
        InviteManagementError::Account(error) => {
            return account_registration_failure(error, username)
        }
        InviteManagementError::RootNotGrantable => {
            return account_registration_failure(AccountManagementError::RootNotGrantable, username)
        }
        InviteManagementError::InviteNotFound => AuthError::InviteCodeNotFound {
            code: code.to_string(),
        },
        InviteManagementError::Unavailable(
            haruspex::invite::policy::InviteAvailability::Expired,
        ) => AuthError::InviteCodeExpired,
        InviteManagementError::Unavailable(
            haruspex::invite::policy::InviteAvailability::Exhausted,
        ) => AuthError::InviteCodeAlreadyUsed,
        InviteManagementError::Store(error) => {
            return GrimoireResponse::failure("Failed to create user", vec![error.into()])
        }
        _ => AuthError::InvalidInviteCode,
    };
    GrimoireResponse::failure("Invalid invite code", vec![detail.into()])
}

/// the account a public invite code produced or linked
pub struct RedeemedInvite {
    pub user: User,
    /// `true` when the code linked a device to an existing account
    pub account_link: bool,
}

/// map a haruspex invite refusal onto grimoire's response, keeping the
/// messages clients already see.
fn invite_failure<T>(error: InviteManagementError, fallback: &str) -> GrimoireResponse<T> {
    let (message, detail): (&str, AuthError) = match error {
        InviteManagementError::NotAuthorized => (
            "Insufficient permissions",
            AuthError::InsufficientPermissions,
        ),
        InviteManagementError::AccountNotFound => {
            ("target user not found", AuthError::UserNotFound)
        }
        InviteManagementError::InviteNotFound => {
            ("invite code not found", AuthError::InvalidInviteCode)
        }
        InviteManagementError::RootNotGrantable => (
            "cannot create invite codes that grant root role",
            AuthError::InsufficientPermissions,
        ),
        InviteManagementError::LinkForRoot => (
            "cannot create account-link codes for root user",
            AuthError::InsufficientPermissions,
        ),
        InviteManagementError::InvalidLinkTarget => (
            "an account-link code needs a target account, and only it may have one",
            AuthError::InvalidInviteCode,
        ),
        InviteManagementError::Account(error) => return account_failure(error, fallback, ""),
        InviteManagementError::Unavailable(_) | InviteManagementError::NotRegistrationCode => {
            ("Invalid invite code", AuthError::InvalidInviteCode)
        }
        InviteManagementError::Store(error) => (fallback, error.into()),
    };
    GrimoireResponse::failure(message, vec![detail.into()])
}

/// map a haruspex account refusal onto grimoire's response, keeping the
/// messages and `AuthError` details that clients already see. `username` is
/// the name involved, for conflict details.
fn account_failure<T>(
    error: AccountManagementError,
    fallback: &str,
    username: &str,
) -> GrimoireResponse<T> {
    let (message, detail): (&str, AuthError) = match error {
        AccountManagementError::NotAuthorized => (
            "Insufficient permissions",
            AuthError::InsufficientPermissions,
        ),
        AccountManagementError::NotFound => ("User not found", AuthError::UserNotFound),
        AccountManagementError::UsernameTaken => (
            "username taken",
            AuthError::UserAlreadyExists {
                username: username.to_string(),
            },
        ),
        AccountManagementError::InvalidUsername(invalid) => (
            "invalid username",
            AuthError::InvalidUsername {
                reason: invalid.reason.to_string(),
            },
        ),
        AccountManagementError::RootNotGrantable => (
            "cannot assign root role",
            AuthError::InsufficientPermissions,
        ),
        AccountManagementError::RootProtected => (
            "cannot modify root user",
            AuthError::InsufficientPermissions,
        ),
        AccountManagementError::CannotTargetSelf => (
            "cannot hard-delete your own account",
            AuthError::InsufficientPermissions,
        ),
        AccountManagementError::RootExists => (
            "Root user already exists with different username",
            AuthError::UserAlreadyExists {
                username: username.to_string(),
            },
        ),
        AccountManagementError::Store(error) => (fallback, error.into()),
    };
    GrimoireResponse::failure(message, vec![detail.into()])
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
        match self.repository.bootstrap_root(username).await {
            Ok(user) => GrimoireResponse::success("Root user ready", user),
            Err(error) => account_failure(error, "Failed to create root user", username),
        }
    }

    /// Register a new user with optional invite code validation
    ///
    /// If invite code is an account-link code, returns the existing user
    /// instead of creating a new one. This allows adding new auth methods
    /// (like passkeys) to existing accounts.
    pub async fn register_user(&self, request: &CreateUserRequest) -> GrimoireResponse<User> {
        if let Some(invite_code) = &request.invite_code {
            // an account-link code returns its existing user instead of
            // creating one
            match self.validate_invite_code(invite_code).await {
                Err(err) => {
                    return GrimoireResponse::failure("Invalid invite code", vec![err.into()]);
                }
                Ok(code) if code.is_account_link_code() => {
                    let Some(target_user_id) = code.get_target_user_id() else {
                        return GrimoireResponse::failure(
                            "Account-link code has no target user",
                            vec![AuthError::InvalidInviteCode.into()],
                        );
                    };
                    return self
                        .redeem_account_link(&code.code, target_user_id, None)
                        .await;
                }
                Ok(_) => {}
            }
            // the code's role applies, and creating the account and spending
            // the code happen in one transaction
            return match self
                .repository
                .register_with_invite(invite_code, &request.username)
                .await
            {
                Ok(user) => GrimoireResponse::success("User registered successfully", user),
                Err(error) => registration_failure(error, invite_code, &request.username),
            };
        }

        match self
            .repository
            .create_account(
                &request.username,
                request.role.unwrap_or_else(super::default_role),
            )
            .await
        {
            Ok(user) => GrimoireResponse::success("User registered successfully", user),
            Err(error) => account_registration_failure(error, &request.username),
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
        let invite = match self.validate_invite_code(code).await {
            Ok(invite) => invite,
            Err(err) => return GrimoireResponse::failure("invalid invite code", vec![err.into()]),
        };
        if invite.is_account_link_code() {
            let Some(target) = invite.get_target_user_id() else {
                return GrimoireResponse::failure(
                    "invalid account-link code",
                    vec![AuthError::InvalidInviteCode.into()],
                );
            };
            let linked = self.redeem_account_link(code, target, node_id).await;
            return match linked.data {
                Some(user) if linked.success => GrimoireResponse::success(
                    "logged in via account-link code",
                    RedeemedInvite {
                        user,
                        account_link: true,
                    },
                ),
                _ => GrimoireResponse::failure(&linked.message, linked.errors),
            };
        }
        let Some(username) = username else {
            return GrimoireResponse::failure(
                "username required",
                vec![crate::error::ErrorDetail::new(
                    "bad_request",
                    "username required",
                    "username is required for invite codes",
                )],
            );
        };
        let registered = self
            .register_user(&CreateUserRequest {
                username: username.to_string(),
                role: None,
                invite_code: Some(code.to_string()),
            })
            .await;
        let Some(user) = registered.data.filter(|_| registered.success) else {
            return GrimoireResponse::failure(&registered.message, registered.errors);
        };
        if let Some(node_id) = node_id {
            let _ = self.add_peer_node(&user.id, node_id, None).await;
        }
        GrimoireResponse::success(
            "user created successfully",
            RedeemedInvite {
                user,
                account_link: false,
            },
        )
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
        let result = match request.role {
            Some(role) => {
                self.repository
                    .set_role_as(&requesting_user.id, user_id, role)
                    .await
            }
            None => match self.repository.find_user_by_id(user_id).await {
                Ok(Some(user)) => Ok(user),
                Ok(None) => Err(AccountManagementError::NotFound),
                Err(error) => Err(AccountManagementError::Store(StoreError::Conflict(
                    error.to_string(),
                ))),
            },
        };
        match result {
            Ok(user) => GrimoireResponse::success("User updated successfully", user),
            Err(error) => account_failure(error, "Failed to update user", ""),
        }
    }

    /// Delete user account (soft delete)
    pub async fn delete_user(&self, user_id: &str, requesting_user: &User) -> GrimoireResponse<()> {
        match self
            .repository
            .delete_user_as(&requesting_user.id, user_id)
            .await
        {
            Ok(()) => GrimoireResponse::success("User deleted successfully", ()),
            Err(error) => account_failure(error, "Failed to delete user", ""),
        }
    }

    /// Restore a soft-deleted user. only admins may call this.
    /// restoring the identity makes its active devices usable again.
    pub async fn restore_user(
        &self,
        user_id: &str,
        requesting_user: &User,
    ) -> GrimoireResponse<User> {
        match self
            .repository
            .restore_user_as(&requesting_user.id, user_id)
            .await
        {
            Ok(user) => GrimoireResponse::success("User restored", user),
            Err(error) => account_failure(error, "Failed to restore user", ""),
        }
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
            return account_failure(error, "failed to look up user", "");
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
        match self.repository.generate_api_key(user_id).await {
            Ok(user) => GrimoireResponse::success("API key generated successfully", user),
            Err(err) => GrimoireResponse::failure("Failed to generate API key", vec![err.into()]),
        }
    }

    /// Revoke (clear) a user's API key
    ///
    pub async fn revoke_api_key(&self, user_id: &str) -> GrimoireResponse<User> {
        match self.repository.revoke_api_key(user_id).await {
            Ok(user) => GrimoireResponse::success("API key revoked successfully", user),
            Err(err) => GrimoireResponse::failure("Failed to revoke API key", vec![err.into()]),
        }
    }

    /// check whether an account has an active API key.
    pub async fn api_key_status(&self, user_id: &str) -> GrimoireResponse<ApiKeyStatusResponse> {
        match self.repository.find_active_user_by_id(user_id).await {
            Ok(Some(_)) => {}
            Ok(_) => {
                return GrimoireResponse::failure(
                    "user not found",
                    vec![AuthError::UserNotFound.into()],
                )
            }
            Err(error) => {
                return GrimoireResponse::failure("failed to get user", vec![error.into()])
            }
        }
        match self.repository.has_api_key(user_id).await {
            Ok(has_api_key) => GrimoireResponse::success(
                "api key status retrieved",
                ApiKeyStatusResponse {
                    has_api_key,
                    api_key_preview: None,
                },
            ),
            Err(error) => GrimoireResponse::failure("failed to check api key", vec![error.into()]),
        }
    }

    /// ensure a user has an API key, generating one if missing.
    ///
    /// only a newly issued key is returned; an existing key is not exposed.
    ///
    /// Used during federation sync to ensure federated users can authenticate
    /// for P2P api requests.
    pub async fn ensure_api_key(&self, user: User) -> GrimoireResponse<User> {
        match self.repository.ensure_api_key(user).await {
            Ok((user, true)) => {
                GrimoireResponse::success("api key generated for federated user", user)
            }
            Ok((user, false)) => GrimoireResponse::success("user already has api key", user),
            Err(err) => GrimoireResponse::failure(
                "failed to ensure api key for federated user",
                vec![err.into()],
            ),
        }
    }

    /// List users with pagination and filtering
    pub async fn list_users(
        &self,
        params: &UserQueryParams,
        requesting_user: &User,
    ) -> GrimoireResponse<Vec<User>> {
        match self
            .repository
            .list_users_as(&requesting_user.id, params)
            .await
        {
            Ok(users) => GrimoireResponse::success(format!("Found {} user(s)", users.len()), users),
            Err(error) => account_failure(error, "Failed to list users", ""),
        }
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
        match self
            .repository
            .create_invites_as(&requesting_user.id, request, &codes)
            .await
        {
            Ok(invites) => GrimoireResponse::success(
                format!("Generated {} invite code(s)", invites.len()),
                invites,
            ),
            Err(error) => invite_failure(error, "Failed to create invite code"),
        }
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
        match self
            .repository
            .create_pairing_code(grants_role, max_uses, &code)
            .await
        {
            Ok(invite) => GrimoireResponse::success("player pairing code generated", invite),
            Err(error) => invite_failure(error, "failed to create player pairing code"),
        }
    }

    /// update the current user's own username
    ///
    /// validates uniqueness and format. any authenticated user can call this for themselves.
    pub async fn update_username(
        &self,
        user_id: &str,
        new_username: &str,
    ) -> GrimoireResponse<WhoAmIResponse> {
        match self.repository.rename_self(user_id, new_username).await {
            Ok(user) => GrimoireResponse::success(
                "username updated",
                WhoAmIResponse {
                    user_id: user.id,
                    username: user.username,
                    role: user.role.to_string(),
                },
            ),
            Err(error) => account_failure(error, "failed to update username", new_username),
        }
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
        match self.repository.create_self_link(user_id, &code).await {
            Ok(invite) => GrimoireResponse::success(
                "account-link code generated",
                SelfAccountLinkResponse {
                    code,
                    expires_at: invite.link_expires_at.unwrap_or(0),
                },
            ),
            Err(error) => invite_failure(error, "failed to create invite code"),
        }
    }

    /// list the caller's own active account-link invite codes
    pub async fn list_own_invite_codes(&self, user_id: &str) -> GrimoireResponse<Vec<InviteCode>> {
        match self.repository.list_own_invite_codes(user_id).await {
            Ok(codes) => GrimoireResponse::success("ok", codes),
            Err(err) => GrimoireResponse::failure("failed to list invite codes", vec![err.into()]),
        }
    }

    /// revoke one of the caller's own account-link invite codes
    pub async fn revoke_own_invite_code(&self, code: &str, user_id: &str) -> GrimoireResponse<()> {
        match self
            .repository
            .deactivate_own_invite_code(code, user_id)
            .await
        {
            Ok(true) => GrimoireResponse::success("invite code revoked", ()),
            Ok(false) => GrimoireResponse::failure(
                "not found",
                vec![crate::error::ErrorDetail::new(
                    "not_found",
                    "not found",
                    "invite code not found or does not belong to this user",
                )],
            ),
            Err(err) => GrimoireResponse::failure("failed to revoke invite code", vec![err.into()]),
        }
    }

    /// Validate an invite code (private helper)
    async fn validate_invite_code(&self, code: &str) -> AuthResult<InviteCode> {
        let invite_code = self
            .repository
            .find_invite_code(code)
            .await?
            .ok_or_else(|| AuthError::InviteCodeNotFound {
                code: code.to_string(),
            })?;

        match invite_code.availability_at(OffsetDateTime::now_utc().unix_timestamp()) {
            haruspex::invite::policy::InviteAvailability::Available => Ok(invite_code),
            haruspex::invite::policy::InviteAvailability::Expired => {
                Err(AuthError::InviteCodeExpired)
            }
            haruspex::invite::policy::InviteAvailability::Exhausted => {
                Err(AuthError::InviteCodeAlreadyUsed)
            }
            haruspex::invite::policy::InviteAvailability::Inactive => {
                Err(AuthError::InvalidInviteCode)
            }
        }
    }

    /// Check an invite code and return its data if valid (public version)
    ///
    /// This allows callers to inspect the invite code type before registration.
    /// Useful for determining if this is an account-link code.
    pub async fn check_invite_code(&self, code: &str) -> GrimoireResponse<InviteCode> {
        match self.validate_invite_code(code).await {
            Ok(invite_code) => GrimoireResponse::success("Invite code is valid", invite_code),
            Err(err) => GrimoireResponse::failure("Invalid invite code", vec![err.into()]),
        }
    }

    /// Mark an invite code as used by a specific user
    ///
    /// This is a public wrapper for the repository method, used when redeeming
    /// account-link codes outside the normal user registration flow.
    pub async fn mark_invite_used(&self, code: &str, used_by_id: &str) -> GrimoireResponse<()> {
        match self.repository.find_invite_code(code).await {
            Ok(Some(invite)) if invite.is_account_link_code() => {
                let result = self.redeem_account_link(code, used_by_id, None).await;
                return if result.is_success() {
                    GrimoireResponse::success("invite code marked as used", ())
                } else {
                    GrimoireResponse::failure(&result.message, result.errors)
                };
            }
            Err(error) => {
                return GrimoireResponse::failure(
                    "failed to check invite code",
                    vec![error.into()],
                );
            }
            _ => {}
        }
        match self.repository.use_invite_code(code, used_by_id).await {
            Ok(()) => GrimoireResponse::success("invite code marked as used", ()),
            Err(err) => {
                GrimoireResponse::failure("failed to mark invite code as used", vec![err.into()])
            }
        }
    }

    /// redeem an account-link code. callers must authenticate any supplied peer.
    pub async fn redeem_account_link(
        &self,
        code: &str,
        user_id: &str,
        node_id: Option<&str>,
    ) -> GrimoireResponse<User> {
        let user = match self.repository.find_active_user_by_id(user_id).await {
            Ok(Some(user)) => user,
            Ok(_) => {
                return GrimoireResponse::failure(
                    "linked user not found",
                    vec![AuthError::UserNotFound.into()],
                );
            }
            Err(error) => {
                return GrimoireResponse::failure("failed to get linked user", vec![error.into()]);
            }
        };
        match self
            .repository
            .redeem_account_link(code, user_id, node_id)
            .await
        {
            Ok(()) => GrimoireResponse::success("account linked successfully", user),
            Err(error) => {
                GrimoireResponse::failure("failed to redeem account link", vec![error.into()])
            }
        }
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
        match self.repository.create_link_for_setup(user_id, &code).await {
            Ok(invite) => GrimoireResponse::success("account-link invite code created", invite),
            Err(error) => invite_failure(error, "failed to create invite code"),
        }
    }

    /// List invite codes
    pub async fn list_invite_codes(
        &self,
        active_only: bool,
        requesting_user: &User,
    ) -> GrimoireResponse<Vec<InviteCode>> {
        match self
            .repository
            .list_invite_codes_as(&requesting_user.id, active_only)
            .await
        {
            Ok(codes) => {
                GrimoireResponse::success(format!("Found {} invite code(s)", codes.len()), codes)
            }
            Err(error) => invite_failure(error, "Failed to list invite codes"),
        }
    }

    /// Deactivate an invite code
    pub async fn deactivate_invite_code(
        &self,
        code: &str,
        requesting_user: &User,
    ) -> GrimoireResponse<()> {
        match self
            .repository
            .deactivate_invite_code_as(&requesting_user.id, code)
            .await
        {
            Ok(()) => GrimoireResponse::success("Invite code deactivated successfully", ()),
            Err(error) => invite_failure(error, "Failed to deactivate invite code"),
        }
    }

    /// Deactivate all active invite codes that haven't been used
    pub async fn deactivate_all_active_invites(
        &self,
        requesting_user: &User,
    ) -> GrimoireResponse<u64> {
        match self
            .repository
            .deactivate_all_unused_invites_as(&requesting_user.id)
            .await
        {
            Ok(count) => {
                GrimoireResponse::success(format!("{} invite code(s) deactivated", count), count)
            }
            Err(error) => invite_failure(error, "Failed to deactivate invite codes"),
        }
    }

    /// Update the role granted by an active invite code
    pub async fn update_invite_role(
        &self,
        code: &str,
        role: UserRole,
        requesting_user: &User,
    ) -> GrimoireResponse<()> {
        match self
            .repository
            .update_invite_role_as(&requesting_user.id, code, role)
            .await
        {
            Ok(()) => GrimoireResponse::success("Invite code role updated successfully", ()),
            Err(error) => invite_failure(error, "Failed to update invite code role"),
        }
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
        match self
            .repository
            .upsert_peer_node(user_id, node_id, instance_name)
            .await
        {
            Ok(peer_node) => GrimoireResponse::success("Peer node upserted", peer_node),
            Err(error) => device_failure(error, "Failed to upsert peer node"),
        }
    }

    /// admin assignment of a peer node to a user; never the root user
    pub async fn assign_peer_node(
        &self,
        user_id: &str,
        node_id: &str,
        instance_name: Option<&str>,
    ) -> GrimoireResponse<UserPeerNode> {
        match self
            .repository
            .assign_peer_node(user_id, node_id, instance_name)
            .await
        {
            Ok(peer_node) => GrimoireResponse::success("Peer node assigned", peer_node),
            Err(error) => device_failure(error, "Failed to assign peer node"),
        }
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
        match self
            .repository
            .allow_peer_node(node_id, user_id, username, role)
            .await
        {
            Ok(allowed) => GrimoireResponse::success("peer node linked", allowed),
            Err(error) => device_failure(error, "failed to link peer node"),
        }
    }

    /// Get peer nodes for a user. when `include_deleted` is true, soft-
    /// deleted peer rows are included alongside active ones.
    pub async fn get_user_peer_nodes(
        &self,
        user_id: &str,
        include_deleted: bool,
    ) -> GrimoireResponse<Vec<UserPeerNode>> {
        match self
            .repository
            .get_user_peer_nodes(user_id, include_deleted)
            .await
        {
            Ok(nodes) => GrimoireResponse::success("Peer nodes retrieved", nodes),
            Err(error) => device_failure(error, "Failed to get peer nodes"),
        }
    }

    /// Soft-delete a peer node (sets `deleted_at`). the row stays in the
    /// table so its node_id is reserved; future handshakes from this
    /// node_id will land in the knock queue and surface as "from deleted
    /// device" until restored.
    pub async fn remove_peer_node(&self, user_id: &str, node_id: &str) -> GrimoireResponse<()> {
        match self.repository.remove_peer_node(user_id, node_id).await {
            Ok(()) => GrimoireResponse::success("Peer node removed", ()),
            Err(err) => GrimoireResponse::failure("Failed to remove peer node", vec![err.into()]),
        }
    }

    /// Restore a soft-deleted peer node.
    pub async fn restore_peer_node(&self, user_id: &str, node_id: &str) -> GrimoireResponse<()> {
        match self.repository.restore_peer_node(user_id, node_id).await {
            Ok(()) => GrimoireResponse::success("Peer node restored", ()),
            Err(err) => GrimoireResponse::failure("Failed to restore peer node", vec![err.into()]),
        }
    }

    /// Permanently delete a peer node row (hard DELETE). reserved for
    /// cli cleanup tooling.
    pub async fn hard_delete_peer_node(
        &self,
        user_id: &str,
        node_id: &str,
    ) -> GrimoireResponse<()> {
        match self
            .repository
            .hard_delete_peer_node(user_id, node_id)
            .await
        {
            Ok(()) => GrimoireResponse::success("Peer node hard-deleted", ()),
            Err(err) => {
                GrimoireResponse::failure("Failed to hard-delete peer node", vec![err.into()])
            }
        }
    }

    /// Permanently delete peer rows by node id across all user
    /// associations. returns rows deleted.
    pub async fn hard_delete_peer_node_by_node_id(&self, node_id: &str) -> GrimoireResponse<u64> {
        match self
            .repository
            .hard_delete_peer_node_by_node_id(node_id)
            .await
        {
            Ok(count) => GrimoireResponse::success("Peer node hard-deleted", count),
            Err(err) => {
                GrimoireResponse::failure("Failed to hard-delete peer node", vec![err.into()])
            }
        }
    }

    /// Move a peer-node association to a different user and clear any
    /// soft-delete state on the peer row.
    pub async fn reassign_peer_node_user(
        &self,
        node_id: &str,
        user_id: &str,
    ) -> GrimoireResponse<()> {
        match self
            .repository
            .reassign_peer_node_user(node_id, user_id)
            .await
        {
            Ok(()) => GrimoireResponse::success("Peer node reassigned", ()),
            Err(error) => device_failure(error, "Failed to reassign peer node"),
        }
    }

    /// Update last_seen_at for a peer node (called on P2P connection)
    pub async fn touch_peer_node(&self, node_id: &str) -> GrimoireResponse<()> {
        match self.repository.touch_peer_node(node_id).await {
            Ok(()) => GrimoireResponse::success("Peer node touched", ()),
            Err(err) => GrimoireResponse::failure("Failed to touch peer node", vec![err.into()]),
        }
    }

    /// Get all peer nodes across all users. when `include_deleted` is
    /// true, soft-deleted peer rows and peers under soft-deleted users
    /// are included.
    pub async fn get_all_peer_nodes(
        &self,
        include_deleted: bool,
    ) -> GrimoireResponse<Vec<PeerNodeWithUser>> {
        match self.repository.get_all_peer_nodes(include_deleted).await {
            Ok(nodes) => GrimoireResponse::success("Peer nodes retrieved", nodes),
            Err(error) => device_failure(error, "Failed to get peer nodes"),
        }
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
        match self
            .repository
            .upsert_peer_node(user_id, node_id, instance_name)
            .await
        {
            Ok(peer_node) => GrimoireResponse::success("peer node linked", peer_node),
            Err(error) => device_failure(error, "failed to link peer node"),
        }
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
