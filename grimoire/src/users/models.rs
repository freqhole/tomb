//! User system models
//!
//! This module contains all data types and structures used in the user system,
//! including users, roles, invite codes, favorites, ratings, and authentication.

use crate::error::ErrorDetail;
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// the role a user holds. one type across haruspex and grimoire: ordered
/// viewer < member < admin < root, so "at least admin" is `role >= Role::Admin`.
pub use haruspex::acl::Role as UserRole;
pub use haruspex::invite::InviteCode;

/// User account information
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct User {
    pub id: String,
    pub username: String,
    pub role: UserRole,
    pub api_key: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
    /// haruspex (federation) user id - links to Supabase identity for P2P auth
    pub haruspex_user_id: Option<String>,
    /// extensible metadata as JSON string
    pub metadata: Option<String>,
}

/// Peer node entry - maps iroh node_ids to users for P2P authentication
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UserPeerNode {
    pub user_id: String,
    pub node_id: String,
    pub instance_name: Option<String>,
    pub metadata: Option<String>,
    pub created_at: i64,
    pub last_seen_at: Option<i64>,
    /// soft-delete timestamp. set when the node is removed via the admin
    /// ui or when the owning user is soft-deleted (cascade). active rows
    /// have `deleted_at = None`. node_id is unique across the whole table
    /// (including soft-deleted rows) so a deleted node_id cannot be
    /// silently re-registered without an admin restoring it first.
    pub deleted_at: Option<i64>,
}

// favorites/ratings types (FavoriteTarget, RatingTarget, UserFavorite,
// UserRating) live in the `favoritez` submodule and are re-exported from
// users::mod for convenience

/// Request to create a new user
#[derive(Debug, Clone, Serialize, Deserialize, clap::Parser)]
pub struct CreateUserRequest {
    /// Username for the new user
    #[arg(long)]
    pub username: String,
    /// User role (admin or member)
    #[arg(long)]
    pub role: Option<UserRole>,
    /// Invite code to validate registration
    #[arg(long)]
    pub invite_code: Option<String>,
}

/// Request to create an invite code
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateInviteCodeRequest {
    pub link_for_user_id: Option<String>,
    pub expires_hours: Option<u32>,
    /// role granted to users who register with this code (default: Member)
    pub grants_role: Option<UserRole>,
    /// redemption quota: `None`/`Some(1)` is the original single-use
    /// behavior; `Some(n)` for `n > 1` allows `n` redemptions; `Some(0)` or
    /// negative means unlimited redemptions while the code is otherwise
    /// valid (active, not expired).
    pub max_uses: Option<i64>,
}

// favorites/ratings request types (SetFavoriteRequest, SetRatingRequest) live
// in the `favoritez` submodule and are re-exported from users::mod

/// Authentication and user system errors
#[derive(Debug, Error)]
pub enum AuthError {
    #[error("User not found")]
    UserNotFound,

    #[error("User not found: {username}")]
    UserNotFoundByUsername { username: String },

    #[error("User already exists: {username}")]
    UserAlreadyExists { username: String },

    #[error("Invalid rating: {rating} (must be between {min} and {max})")]
    InvalidRating { rating: i32, min: i32, max: i32 },

    #[error("Authentication required")]
    AuthenticationRequired,

    #[error("Invalid API key")]
    InvalidApiKey,

    #[error("Database error: {0}")]
    Database(String),

    #[error("Serialization error: {0}")]
    Serialization(#[from] serde_json::Error),
}

impl From<sqlx::Error> for AuthError {
    fn from(err: sqlx::Error) -> Self {
        AuthError::Database(err.to_string())
    }
}

impl From<haruspex::error::StoreError> for AuthError {
    fn from(err: haruspex::error::StoreError) -> Self {
        AuthError::Database(err.to_string())
    }
}

impl From<crate::error::GrimoireError> for AuthError {
    fn from(err: crate::error::GrimoireError) -> Self {
        AuthError::Database(err.to_string())
    }
}

impl From<AuthError> for ErrorDetail {
    fn from(err: AuthError) -> Self {
        let error_type = match &err {
            AuthError::UserNotFound => "user_not_found",
            AuthError::UserNotFoundByUsername { .. } => "user_not_found",
            AuthError::UserAlreadyExists { .. } => "user_already_exists",
            AuthError::InvalidRating { .. } => "invalid_rating",
            AuthError::AuthenticationRequired => "authentication_required",
            AuthError::InvalidApiKey => "invalid_api_key",
            AuthError::Database(_) => "database_error",
            AuthError::Serialization(_) => "serialization_error",
        };

        let title = error_type
            .split('_')
            .map(|word| {
                let mut chars = word.chars();
                match chars.next() {
                    None => String::new(),
                    Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                }
            })
            .collect::<Vec<_>>()
            .join(" ");

        ErrorDetail {
            error_type: error_type.to_string(),
            title,
            detail: err.to_string(),
        }
    }
}

/// Result type for auth operations
pub type AuthResult<T> = Result<T, AuthError>;

// ============================================================================
// CLI Response Types
// ============================================================================

/// Response for user creation (CLI output)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UserCreatedResponse {
    pub id: String,
    pub username: String,
    pub role: String,
    pub created_at: i64,
}

// ============================================================================
// API Response Types (for typescript codegen): haruspex owns them
// ============================================================================

pub use haruspex::api::profile::{
    ApiKeyRegenerateResponse, ApiKeyStatusResponse, RedeemInviteRequest, RevokeOwnInviteRequest,
    SelfAccountLinkResponse, UpdateUsernameRequest, WhoAmIResponse,
};
