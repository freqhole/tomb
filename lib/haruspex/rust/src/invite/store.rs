//! invite codes for the knock-free onboarding path: a code that grants a
//! role on redemption, either for a brand-new identity
//! (`InviteCodeType::Invite`) or to link a new device onto an existing
//! identity (`InviteCodeType::AccountLink`), or to admit an identity to one
//! app resource (`InviteCodeType::AppMembership`).
//!
//! the store provides crud and applies usage limits during redemption.
//! `InviteCode` uses the shared invite availability policy. callers must
//! also authorize creation and validate the target and granted role.
//!
//! `generate_invite_code` produces an alphanumeric code. the onboarding
//! module also supports caller-supplied wordlists and numeric codes. the
//! store only persists the code string it is given.

use async_trait::async_trait;
use rand::RngExt;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;

use super::policy::{InviteAvailability, InviteUsage};
use crate::account::{Account, AccountManagementError};
use crate::acl::{Resource, Role};
use crate::error::StoreError;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum InviteCodeType {
    /// a regular invite: redeeming it creates a brand-new identity.
    #[default]
    Invite,
    /// redeeming it links a new device onto an existing identity
    /// (`link_for_user_id`) rather than creating one.
    AccountLink,
    /// admits the redeeming identity to one app resource (`resource`). it never
    /// registers an account; see `ResourceHost::redeem_invite`.
    AppMembership,
}

impl InviteCodeType {
    pub fn as_str(&self) -> &'static str {
        match self {
            InviteCodeType::Invite => "invite",
            InviteCodeType::AccountLink => "account-link",
            InviteCodeType::AppMembership => "app-membership",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "invite" => Some(InviteCodeType::Invite),
            "account-link" => Some(InviteCodeType::AccountLink),
            "app-membership" => Some(InviteCodeType::AppMembership),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct InviteCode {
    pub id: Uuid,
    pub code: String,
    pub code_type: InviteCodeType,
    /// role granted to whoever redeems this code. meaningless for
    /// `AccountLink` codes (redeeming one links a device onto
    /// `link_for_user_id`'s existing role rather than granting a fresh one)
    /// but still stored.
    pub grants_role: Role,
    /// set only for `AccountLink` codes: the identity this code links a new
    /// device onto.
    pub link_for_user_id: Option<Uuid>,
    /// expiry for every code type, in unix seconds; `None` never expires.
    /// account-link codes expire after `ACCOUNT_LINK_TTL_SECS`. the name
    /// predates the other types.
    pub link_expires_at: Option<i64>,
    pub created_at: i64,
    /// first redemption's timestamp, kept for back-compat reads - no
    /// longer the sole record of usage, see `max_uses`/`use_count`.
    pub used_at: Option<i64>,
    /// first redemption's identity, kept for back-compat reads - see
    /// `used_at`.
    pub used_by: Option<Uuid>,
    pub is_active: bool,
    /// `<= 0` means unlimited redemptions while otherwise valid; `>= 1`
    /// caps total redemptions at that count. every code issued before
    /// this field existed defaults to `1` (preserves the original
    /// single-use behavior exactly - see the migration that added this).
    pub max_uses: i64,
    /// how many times this code has actually been redeemed so far -
    /// compared against `max_uses` by `is_valid_for_use`.
    pub use_count: i64,
    /// the resource an `AppMembership` code admits to; `None` on every other type.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource: Option<Resource>,
    /// the canonical identity key an `AppMembership` code is bound to, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recipient: Option<String>,
}

impl InviteCode {
    pub fn availability(&self, now: i64) -> InviteAvailability {
        InviteUsage {
            is_active: self.is_active,
            expires_at: self.link_expires_at,
            max_uses: self.max_uses,
            use_count: self.use_count,
        }
        .availability(now)
    }

    pub fn is_account_link(&self) -> bool {
        self.code_type == InviteCodeType::AccountLink
    }

    pub fn is_expired(&self, now: i64) -> bool {
        self.availability(now) == InviteAvailability::Expired
    }

    /// active, not expired, and under its redemption quota - the
    /// availability before redemption; the store must still check atomically.
    pub fn is_valid_for_use(&self, now: i64) -> bool {
        self.availability(now) == InviteAvailability::Available
    }
}

/// invite-code crud. authorization (who may create a code, whether the
/// requested role/target user is allowed) is an app-level concern layered on
/// top - see this module's doc comment.
#[async_trait]
pub trait InviteStore: Send + Sync {
    async fn create_invite(&self, invite: InviteCode) -> Result<InviteCode, StoreError>;
    async fn find_by_code(&self, code: &str) -> Result<Option<InviteCode>, StoreError>;
    /// atomically checks that a code is still active, unexpired and under
    /// its use quota, then records one redemption. also stamps the legacy
    /// singular `used_at`/`used_by` columns on the first redemption only.
    /// `used_at` is the current unix timestamp.
    async fn redeem(&self, code: &str, used_by: Uuid, now: i64) -> Result<InviteCode, StoreError>;
    /// deactivate a code so it can no longer be redeemed, even if it still
    /// has redemptions left under its quota.
    async fn deactivate(&self, code: &str) -> Result<(), StoreError>;
    async fn list_active(&self) -> Result<Vec<InviteCode>, StoreError>;
    /// all invite codes regardless of active/used status, ordered by
    /// `created_at` desc.
    async fn list_all(&self) -> Result<Vec<InviteCode>, StoreError>;
    /// deactivate every code that is still active and has never been
    /// redeemed (`use_count = 0`). codes with at least one redemption are
    /// left untouched. returns the number of codes affected.
    async fn deactivate_all_unused(&self) -> Result<u64, StoreError>;
    /// update the role a code grants on redemption. only applies when the
    /// code is still active and has never been redeemed - an already-used,
    /// deactivated, or quota-exhausted code is silently left unchanged (the
    /// caller can check the returned code to detect this if needed).
    async fn update_grants_role(&self, code: &str, role: Role) -> Result<InviteCode, StoreError>;
}

/// identity-scoped invite management. callers must authorize the identity.
#[async_trait]
pub trait InviteManagementStore: Send + Sync {
    /// list active, never-used account-link codes, newest first. expired
    /// codes remain visible until deactivated.
    async fn list_account_links(&self, identity_id: Uuid) -> Result<Vec<InviteCode>, StoreError>;

    /// deactivate an active code only if its target still matches.
    /// returns whether a code was deactivated, regardless of its type.
    async fn deactivate_for_identity(
        &self,
        code: &str,
        identity_id: Uuid,
    ) -> Result<bool, StoreError>;
}

/// the 1 hour an account-link code stays redeemable when a person or a setup
/// flow creates one for a single device.
pub const ACCOUNT_LINK_TTL_SECS: i64 = 3600;

/// what an admin asks for when creating invite codes.
#[derive(Debug, Clone)]
pub struct NewInvite {
    pub code_type: InviteCodeType,
    /// role granted on redemption; never `Root`.
    pub grants_role: Role,
    /// required for, and only valid with, `AccountLink` codes.
    pub link_for_user_id: Option<Uuid>,
    pub expires_hours: Option<i64>,
    /// `<= 0` means unlimited.
    pub max_uses: i64,
}

/// where an app-membership code stands. the first four are what its admin
/// sees; an invitee also sees `unavailable` (unknown code, another resource,
/// bound to someone else, blocked or removed caller, or too many failed
/// attempts, never told apart) and `joined` (already admitted at least this high).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AppInviteStatus {
    Available,
    Expired,
    UsedUp,
    Revoked,
    Unavailable,
    Joined,
}

impl zod_gen::ZodSchema for AppInviteStatus {
    fn zod_schema() -> String {
        zod_gen::zod_enum(&Self::ALL.map(Self::as_str))
    }
}

impl AppInviteStatus {
    const ALL: [Self; 6] = [
        Self::Available,
        Self::Expired,
        Self::UsedUp,
        Self::Revoked,
        Self::Unavailable,
        Self::Joined,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Available => "available",
            Self::Expired => "expired",
            Self::UsedUp => "used_up",
            Self::Revoked => "revoked",
            Self::Unavailable => "unavailable",
            Self::Joined => "joined",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|status| status.as_str() == value)
    }
}

impl From<InviteAvailability> for AppInviteStatus {
    fn from(availability: InviteAvailability) -> Self {
        match availability {
            InviteAvailability::Available => Self::Available,
            InviteAvailability::Expired => Self::Expired,
            InviteAvailability::Exhausted => Self::UsedUp,
            InviteAvailability::Inactive => Self::Revoked,
        }
    }
}

/// what the authority tells an invitee about an app-membership code. every
/// field but `status` is `None`/false when the status is `unavailable`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppInviteAnswer {
    pub status: AppInviteStatus,
    /// the role the code grants, or the caller's live role once `joined`.
    pub role: Option<Role>,
    /// unix seconds.
    pub expires_at: Option<i64>,
    /// the code is bound to one identity (necessarily the caller here).
    pub bound: bool,
}

/// a notification-only receipt, addressed to the admins selected at commit.
#[derive(Debug, Clone)]
pub struct InviteJoinNotification {
    pub id: String,
    pub app: String,
    pub redeemer: crate::identity::PeerKey,
    pub name: String,
    pub profile: Option<crate::social::ContactProfile>,
    pub role: Role,
    /// unix seconds.
    pub created_at: i64,
}

impl AppInviteAnswer {
    pub fn unavailable() -> Self {
        Self {
            status: AppInviteStatus::Unavailable,
            role: None,
            expires_at: None,
            bound: false,
        }
    }
}

/// what a resource admin asks for when creating app-membership codes.
#[derive(Debug, Clone)]
pub struct NewResourceInvite {
    /// a non-admin assignable role (viewer or member).
    pub grants_role: Role,
    pub expires_hours: Option<i64>,
    /// `<= 0` means unlimited; a bound code always gets one use.
    pub max_uses: i64,
    /// the canonical identity key the code is for.
    pub recipient: Option<String>,
}

/// why a checked invite operation was refused. `error_type` is a stable
/// snake_case code and `message_key` names the Fluent message for a person.
#[derive(Debug, Error)]
pub enum InviteManagementError {
    #[error("not authorized")]
    NotAuthorized,
    #[error("account not found")]
    AccountNotFound,
    #[error("invite code not found")]
    InviteNotFound,
    #[error("the root role cannot be granted by an invite")]
    RootNotGrantable,
    #[error("account-link codes are not available for the root account")]
    LinkForRoot,
    #[error("an account-link code needs a target account, and only it may have one")]
    InvalidLinkTarget,
    /// the code exists but cannot be redeemed: expired, used up or retired.
    #[error("invite code is not available: {0:?}")]
    Unavailable(InviteAvailability),
    /// the code links a device to an existing account, so it cannot create one.
    #[error("this code links a device and cannot create an account")]
    NotRegistrationCode,
    /// registering with a regular invite needs the name the account will have.
    #[error("a username is required for invite codes")]
    UsernameRequired,
    /// the account-link code cannot link this account or device.
    #[error("account-link conflict: {0}")]
    LinkConflict(String),
    #[error(transparent)]
    Account(#[from] AccountManagementError),
    #[error(transparent)]
    Store(#[from] StoreError),
}

impl InviteManagementError {
    pub fn error_type(&self) -> &'static str {
        match self {
            Self::NotAuthorized => "forbidden",
            Self::AccountNotFound => "account_not_found",
            Self::InviteNotFound => "invite_not_found",
            Self::RootNotGrantable => "root_not_grantable",
            Self::LinkForRoot => "link_for_root",
            Self::InvalidLinkTarget => "invalid_link_target",
            Self::Unavailable(InviteAvailability::Expired) => "invite_expired",
            Self::Unavailable(InviteAvailability::Exhausted) => "invite_exhausted",
            Self::Unavailable(_) => "invite_inactive",
            Self::NotRegistrationCode => "invite_wrong_type",
            Self::UsernameRequired => "username_required",
            Self::LinkConflict(_) => "account_link_conflict",
            Self::Account(error) => error.error_type(),
            Self::Store(_) => "invite_store_failed",
        }
    }

    pub fn message_key(&self) -> &'static str {
        match self {
            Self::NotAuthorized => "error-forbidden",
            Self::AccountNotFound => "error-account-not-found",
            Self::InviteNotFound => "error-invite-not-found",
            Self::RootNotGrantable => "error-root-not-grantable",
            Self::LinkForRoot => "error-link-for-root",
            Self::InvalidLinkTarget => "error-invalid-link-target",
            Self::Unavailable(InviteAvailability::Expired) => "error-invite-expired",
            Self::Unavailable(InviteAvailability::Exhausted) => "error-invite-exhausted",
            Self::Unavailable(_) => "error-invite-inactive",
            Self::NotRegistrationCode => "error-invite-wrong-type",
            Self::UsernameRequired => "error-invite-username-required",
            Self::LinkConflict(_) => "error-invite-link-conflict",
            Self::Account(error) => error.message_key(),
            Self::Store(_) => "error-invite-store-failed",
        }
    }
}

/// checked invite operations. the transport supplies the authenticated actor
/// (an account's identity id); the actor's live role and the invite rules are
/// checked in the same transaction as the change. callers generate the code
/// strings (see `code::generate_code`), so the wordlist stays theirs to load.
#[async_trait]
pub trait ManagedInviteStore: InviteStore {
    /// admins only: create one invite per supplied code, all or none. the
    /// root role cannot be granted, and an account-link target must be an
    /// active account other than root.
    async fn create_as(
        &self,
        actor: Uuid,
        invite: &NewInvite,
        codes: &[String],
        now: i64,
    ) -> Result<Vec<InviteCode>, InviteManagementError>;
    /// an account links a new device onto itself: a one-hour account-link
    /// code. not available for the root account.
    async fn create_self_link(
        &self,
        actor: Uuid,
        code: &str,
        now: i64,
    ) -> Result<InviteCode, InviteManagementError>;
    /// a one-hour account-link code for any active account, root included,
    /// for trusted setup flows that have no actor.
    async fn create_link_for_setup(
        &self,
        target: Uuid,
        code: &str,
        now: i64,
    ) -> Result<InviteCode, InviteManagementError>;
    /// a code that grants a role to a player being paired. pairing has no
    /// actor: possession of the displayed code is the authorization. the root
    /// role cannot be granted.
    async fn create_pairing_code(
        &self,
        grants_role: Role,
        max_uses: i64,
        code: &str,
        now: i64,
    ) -> Result<InviteCode, InviteManagementError>;
    /// admins only.
    async fn list_as(
        &self,
        actor: Uuid,
        active_only: bool,
    ) -> Result<Vec<InviteCode>, InviteManagementError>;
    /// admins only. deactivating a code that does not exist is not an error.
    async fn deactivate_as(&self, actor: Uuid, code: &str) -> Result<(), InviteManagementError>;
    /// admins only: deactivate every active, never-used code.
    async fn deactivate_all_unused_as(&self, actor: Uuid) -> Result<u64, InviteManagementError>;
    /// admins only. the root role cannot be granted.
    async fn update_role_as(
        &self,
        actor: Uuid,
        code: &str,
        role: Role,
    ) -> Result<InviteCode, InviteManagementError>;
    /// create an account from an invite code and redeem the code, in one
    /// transaction, so a single-use code can never create two accounts. the
    /// account gets the code's role. no actor: holding the code is the
    /// authorization. account-link codes are refused.
    async fn register_with_invite(
        &self,
        code: &str,
        username: &str,
        now: i64,
    ) -> Result<Account, InviteManagementError>;
    /// the code, if it can be redeemed now: `InviteNotFound` when unknown,
    /// `Unavailable` when expired, used up or retired.
    async fn check_code(&self, code: &str, now: i64) -> Result<InviteCode, InviteManagementError>;
    /// redeem a public code. an account-link code signs in the account it
    /// links, and links `node_id` as a device; any other code creates an
    /// account named `username` with the code's role. a `node_id` that cannot
    /// be linked to a newly created account does not fail the registration.
    async fn redeem_code(
        &self,
        code: &str,
        username: Option<&str>,
        node_id: Option<&str>,
        now: i64,
    ) -> Result<RedeemedInvite, InviteManagementError>;
    /// redeem an account-link code for `account`, optionally linking
    /// `node_id`, in one transaction. the code must link exactly this account.
    async fn redeem_link(
        &self,
        code: &str,
        account: Uuid,
        node_id: Option<&str>,
        now: i64,
    ) -> Result<Account, InviteManagementError>;
    /// admins of `resource` only (a live direct admin grant on it): create one
    /// app-membership code per supplied code, all or none. only viewer and
    /// member can be granted; a bound code gets exactly one use.
    async fn create_for_resource_as(
        &self,
        actor: Uuid,
        resource: &Resource,
        invite: &NewResourceInvite,
        codes: &[String],
        now: i64,
    ) -> Result<Vec<InviteCode>, InviteManagementError>;
    /// admins of `resource` only: its app-membership codes, newest first.
    async fn list_for_resource_as(
        &self,
        actor: Uuid,
        resource: &Resource,
        now: i64,
    ) -> Result<Vec<InviteCode>, InviteManagementError>;
    /// admins of `resource` only. `InviteNotFound` unless the code is one of its codes.
    async fn deactivate_for_resource_as(
        &self,
        actor: Uuid,
        resource: &Resource,
        code: &str,
        now: i64,
    ) -> Result<(), InviteManagementError>;
    /// admins of `resource` only, and only while the code is active and unused.
    async fn update_role_for_resource_as(
        &self,
        actor: Uuid,
        resource: &Resource,
        code: &str,
        role: Role,
        now: i64,
    ) -> Result<InviteCode, InviteManagementError>;
}

/// what redeeming a public code produced.
#[derive(Debug, Clone)]
pub struct RedeemedInvite {
    pub account: Account,
    /// the code linked a device to an existing account rather than creating one.
    pub account_link: bool,
}

/// generate a random invite code: four groups of four uppercase
/// alphanumeric characters (drawn from an ambiguity-reduced alphabet - no
/// `0`/`O`/`1`/`I`), hyphen-separated, e.g. `"7K4M-QRT9-2XCV-8FHN"`. this
/// crate has no wordlist asset to draw memorable words from (see module
/// docs), so a fixed alphabet stands in for it.
pub fn generate_invite_code() -> String {
    const ALPHABET: &[u8] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
    let mut rng = rand::rng();
    (0..4)
        .map(|_| {
            (0..4)
                .map(|_| ALPHABET[rng.random_range(0..ALPHABET.len())] as char)
                .collect::<String>()
        })
        .collect::<Vec<_>>()
        .join("-")
}

#[cfg(test)]
mod tests;
