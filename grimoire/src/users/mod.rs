//! User system module
//!
//! This module contains application-level user domain logic including
//! user authentication, authorization, and account management, plus
//! domain-agnostic favorites/ratings (see the `favoritez` submodule).

pub(crate) mod accounts;
pub use accounts::{default_role, role_from_setting};
pub mod api_keys;
pub mod devices;
pub mod directory;
pub mod erase;
pub mod favoritez;

pub mod lookup;
pub mod models;
pub mod pairing;
pub mod provision;
pub mod webauthn;
#[cfg(feature = "webauthn")]
pub mod webauthn_ceremony;

// Re-export commonly used types
pub use haruspex::api::passkeys::{
    DeletePasskeyRequest, LinkNodeRequest, PasskeyCredentialSummary, RegisterStartRequest,
    StartLoginRequest, UpdatePasskeyNameRequest,
};
pub use models::{
    // API response types
    ApiKeyRegenerateResponse,
    ApiKeyStatusResponse,
    AuthError,
    CreateInviteCodeRequest,
    CreateUserRequest,
    InviteCode,
    RedeemInviteRequest,
    RevokeOwnInviteRequest,
    SelfAccountLinkResponse,
    UpdateUsernameRequest,
    User,
    UserCreatedResponse,
    // Federation / P2P types
    UserPeerNode,
    UserRole,
    WhoAmIResponse,
};
// re-export favorites/ratings types at the top level - domain-agnostic,
// usable by any domain (music, video, and future ones)
pub use favoritez::{
    FavoriteTarget, FavoritesService, RatingStats, RatingTarget, RatingsService,
    SetFavoriteRequest, SetRatingRequest, UserFavorite, UserRating,
};

/// Find a user by their API key (for authentication)
pub async fn find_user_by_api_key(api_key: &str) -> crate::response::GrimoireResponse<User> {
    lookup::get_user_by_api_key(api_key).await
}

/// Get a user by their ID
pub async fn get_user(user_id: &str) -> crate::response::GrimoireResponse<User> {
    lookup::get_user(user_id).await
}

/// Get the first root user's ID (for system operations like scanning)
///
/// Returns None if no root user exists.
pub async fn get_root_user_id() -> Option<String> {
    let response = lookup::get_first_root_user().await;
    response.data.map(|u| u.id)
}
