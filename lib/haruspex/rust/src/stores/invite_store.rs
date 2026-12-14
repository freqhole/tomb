//! invite codes for the knock-free onboarding path: a code that grants a
//! role on redemption, either for a brand-new identity
//! (`InviteCodeType::Invite`) or to link a new device onto an existing
//! identity (`InviteCodeType::AccountLink`).
//!
//! the store provides crud and applies usage limits during redemption.
//! `InviteCode` uses the shared invite availability policy. callers must
//! also authorize creation and validate the target and granted role.
//!
//! a word-based code generator (drawing memorable words from a wordlist) is
//! deliberately not included here - this crate does not ship word assets.
//! `generate_invite_code` in this module produces a code
//! from random bytes instead (see its doc comment for the exact shape); an
//! app with its own wordlist asset is free to generate its own code string
//! and pass it to `create_invite` - this store's trait only persists
//! whatever code string it's given, it never generates one itself.

use async_trait::async_trait;
use rand::RngExt;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::StoreError;
use crate::onboarding::invite_policy::{InviteAvailability, InviteUsage};
use crate::stores::grant_store::Role;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum InviteCodeType {
    /// a regular invite: redeeming it creates a brand-new identity.
    #[default]
    Invite,
    /// redeeming it links a new device onto an existing identity
    /// (`link_for_user_id`) rather than creating one.
    AccountLink,
}

impl InviteCodeType {
    pub fn as_str(&self) -> &'static str {
        match self {
            InviteCodeType::Invite => "invite",
            InviteCodeType::AccountLink => "account-link",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "invite" => Some(InviteCodeType::Invite),
            "account-link" => Some(InviteCodeType::AccountLink),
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
    /// expiry for `AccountLink` codes (tomb's self-service link flow expires
    /// these in one hour). `None` for regular invites, which don't expire on
    /// their own - `deactivate` is how an admin retires one early.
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
mod tests {
    use super::*;

    fn code(overrides: impl FnOnce(InviteCode) -> InviteCode) -> InviteCode {
        overrides(InviteCode {
            id: Uuid::new_v4(),
            code: "AAAA-BBBB-CCCC-DDDD".to_string(),
            code_type: InviteCodeType::Invite,
            grants_role: Role::Member,
            link_for_user_id: None,
            link_expires_at: None,
            created_at: 100,
            used_at: None,
            used_by: None,
            is_active: true,
            max_uses: 1,
            use_count: 0,
        })
    }

    #[test]
    fn generate_invite_code_has_the_expected_shape() {
        let generated = generate_invite_code();
        let parts: Vec<&str> = generated.split('-').collect();
        assert_eq!(parts.len(), 4);
        for part in parts {
            assert_eq!(part.len(), 4);
            assert!(part
                .chars()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit()));
            assert!(!part.contains(['0', 'O', '1', 'I']));
        }
    }

    #[test]
    fn generate_invite_code_is_not_trivially_repeated() {
        // not a statistical proof, just a smoke check that we aren't
        // returning a constant string.
        let a = generate_invite_code();
        let b = generate_invite_code();
        assert_ne!(a, b);
    }

    #[test]
    fn fresh_invite_is_valid_for_use() {
        let c = code(|c| c);
        assert!(c.is_valid_for_use(1000));
    }

    #[test]
    fn used_invite_is_not_valid_for_use() {
        let c = code(|c| InviteCode {
            used_at: Some(500),
            used_by: Some(Uuid::new_v4()),
            use_count: 1,
            ..c
        });
        assert!(!c.is_valid_for_use(1000));
    }

    #[test]
    fn multi_use_invite_stays_valid_under_quota() {
        let c = code(|c| InviteCode {
            max_uses: 3,
            use_count: 2,
            ..c
        });
        assert!(c.is_valid_for_use(1000));
    }

    #[test]
    fn multi_use_invite_is_invalid_once_quota_reached() {
        let c = code(|c| InviteCode {
            max_uses: 3,
            use_count: 3,
            ..c
        });
        assert!(!c.is_valid_for_use(1000));
    }

    #[test]
    fn non_positive_max_uses_means_unlimited() {
        let c = code(|c| InviteCode {
            max_uses: 0,
            use_count: 1000,
            ..c
        });
        assert!(c.is_valid_for_use(1000));
    }

    #[test]
    fn deactivated_invite_is_not_valid_for_use() {
        let c = code(|c| InviteCode {
            is_active: false,
            ..c
        });
        assert!(!c.is_valid_for_use(1000));
    }

    #[test]
    fn expired_account_link_is_not_valid_for_use() {
        let c = code(|c| InviteCode {
            code_type: InviteCodeType::AccountLink,
            link_expires_at: Some(500),
            ..c
        });
        assert!(!c.is_valid_for_use(1000));
        assert!(c.is_expired(1000));
    }

    #[test]
    fn account_link_before_expiry_is_valid() {
        let c = code(|c| InviteCode {
            code_type: InviteCodeType::AccountLink,
            link_expires_at: Some(1500),
            ..c
        });
        assert!(c.is_valid_for_use(1000));
        assert!(!c.is_expired(1000));
    }

    #[test]
    fn is_account_link_reflects_code_type() {
        let invite = code(|c| c);
        assert!(!invite.is_account_link());

        let link = code(|c| InviteCode {
            code_type: InviteCodeType::AccountLink,
            ..c
        });
        assert!(link.is_account_link());
    }
}
