//! authorization helper functions
//!
//! these helpers are used in route handlers to check if a user
//! has the required role or ownership to perform an action.

use crate::auth::middleware::AuthenticatedUser;
use crate::error::ApiError;
use grimoire::users::UserRole;

/// check if user has at least the required role
///
/// returns `Ok(())` if authorized, `Err(ApiError::Forbidden)` otherwise
pub fn check_role(user: &AuthenticatedUser, required: UserRole) -> Result<(), ApiError> {
    if user.role.has_privilege(required) {
        Ok(())
    } else {
        Err(ApiError::Forbidden)
    }
}
