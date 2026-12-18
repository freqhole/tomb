//! player pairing policy over invite, device and auth stores.

use crate::account::Account;
use crate::account::AccountManagementError;
use crate::acl::Role;
use crate::auth::AuthFailure;
use crate::auth::AuthResolver;
use crate::device::{DeviceManagementError, ManagedDeviceStore};
use crate::error::StoreError;
use crate::invite::policy::InviteAvailability;

use super::{InviteCode, InviteCodeType, InviteManagementError, ManagedInviteStore};

#[derive(Debug, Clone, PartialEq)]
pub struct Paired {
    pub account: Account,
    pub grants_role: Role,
    pub spent_admin_bootstrap: bool,
}

#[derive(Debug)]
pub enum PairRefusal {
    InvalidCode,
    UsernameTaken,
    Store(StoreError),
}

fn management_store_error(message: impl std::fmt::Display) -> StoreError {
    StoreError::Conflict(message.to_string())
}

fn invite_store_error(error: InviteManagementError) -> StoreError {
    match error {
        InviteManagementError::Store(error) => error,
        other => management_store_error(other),
    }
}

fn device_store_error(error: DeviceManagementError) -> StoreError {
    match error {
        DeviceManagementError::Store(error) => error,
        other => management_store_error(other),
    }
}

pub struct PairingDesk<'a, I, D, A>
where
    I: ManagedInviteStore,
    D: ManagedDeviceStore,
    A: AuthResolver,
{
    invites: &'a I,
    devices: &'a D,
    auth: &'a A,
}

impl<'a, I, D, A> PairingDesk<'a, I, D, A>
where
    I: ManagedInviteStore,
    D: ManagedDeviceStore,
    A: AuthResolver,
{
    pub fn new(invites: &'a I, devices: &'a D, auth: &'a A) -> Self {
        Self {
            invites,
            devices,
            auth,
        }
    }
}

impl<I: ManagedInviteStore, D: ManagedDeviceStore, A: AuthResolver> PairingDesk<'_, I, D, A> {
    pub async fn pair(
        &self,
        node_id: &str,
        code: &str,
        display_name: &str,
        now: i64,
    ) -> Result<Paired, PairRefusal> {
        let checked =
            self.invites
                .check_code(code, now)
                .await
                .map_err(|error| match error {
                    InviteManagementError::InviteNotFound
                    | InviteManagementError::Unavailable(_) => PairRefusal::InvalidCode,
                    other => PairRefusal::Store(invite_store_error(other)),
                })?;
        if checked.code_type != InviteCodeType::Invite
            || checked.availability(now) != InviteAvailability::Available
        {
            return Err(PairRefusal::InvalidCode);
        }

        let account = match self.auth.by_node_id(node_id).await {
            Ok(account) => account,
            Err(AuthFailure::Store(error)) => return Err(PairRefusal::Store(error)),
            Err(_) => match self
                .invites
                .redeem_code(code, Some(display_name), None, now)
                .await
            {
                Ok(redeemed) => redeemed.account,
                Err(InviteManagementError::Account(AccountManagementError::UsernameTaken)) => {
                    return Err(PairRefusal::UsernameTaken);
                }
                Err(
                    InviteManagementError::InviteNotFound | InviteManagementError::Unavailable(_),
                ) => {
                    return Err(PairRefusal::InvalidCode);
                }
                Err(error) => return Err(PairRefusal::Store(invite_store_error(error))),
            },
        };

        self.devices
            .link_device(account.id, node_id, None, now)
            .await
            .map_err(device_store_error)
            .map_err(PairRefusal::Store)?;

        Ok(Paired {
            account,
            grants_role: checked.grants_role,
            spent_admin_bootstrap: checked.grants_role == Role::Admin && checked.max_uses == 1,
        })
    }

    pub async fn current_code(
        &self,
        hint: Option<&str>,
        now: i64,
    ) -> Result<InviteCode, StoreError> {
        if let Some(hint) = hint {
            match self.invites.check_code(hint, now).await {
                Ok(invite) => return Ok(invite),
                Err(
                    InviteManagementError::InviteNotFound | InviteManagementError::Unavailable(_),
                ) => {}
                Err(error) => return Err(invite_store_error(error)),
            }
        }

        let has_devices = self
            .devices
            .has_active_devices()
            .await
            .map_err(device_store_error)?;
        let (role, max_uses) = if has_devices {
            (Role::Member, 0)
        } else {
            (Role::Admin, 1)
        };
        self.new_code(role, max_uses, now).await
    }

    pub async fn new_code(
        &self,
        role: Role,
        max_uses: i64,
        now: i64,
    ) -> Result<InviteCode, StoreError> {
        let code = super::code::generate_numeric_code(6);
        self.invites
            .create_pairing_code(role, max_uses, &code, now)
            .await
            .map_err(invite_store_error)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::sqlite::SqliteAccountStore;
    use crate::account::{AccountStore, ManagedAccountStore, ROOT_GRANTOR};
    use crate::auth::sqlite::SqliteAuthStore;
    use crate::device::sqlite::SqliteDeviceStore;
    use crate::invite::sqlite::SqliteInviteStore;
    use sqlx::SqlitePool;
    use uuid::Uuid;

    struct World {
        pool: SqlitePool,
        invites: SqliteInviteStore,
        devices: SqliteDeviceStore,
        auth: SqliteAuthStore,
    }

    async fn world() -> World {
        let pool = crate::sqlite::test_pool().await;
        let accounts = SqliteAccountStore::new(pool.clone());
        accounts.bootstrap_root("freqroot", 1).await.unwrap();
        World {
            pool: pool.clone(),
            invites: SqliteInviteStore::new(pool.clone()),
            devices: SqliteDeviceStore::new(pool.clone()),
            auth: SqliteAuthStore::new(pool),
        }
    }

    fn node(letter: char) -> String {
        letter.to_string().repeat(64)
    }

    #[tokio::test]
    async fn valid_code_creates_account_and_device() {
        let w = world().await;
        w.invites
            .create_pairing_code(Role::Member, 0, "123456", 10)
            .await
            .unwrap();
        let desk = PairingDesk::new(&w.invites, &w.devices, &w.auth);
        let paired = desk
            .pair(&node('a'), "123456", "new-player", 20)
            .await
            .unwrap();
        assert_eq!(paired.account.username, "new-player");
        assert_eq!(
            w.devices
                .list_for_account(paired.account.id, false)
                .await
                .unwrap()
                .len(),
            1
        );
    }

    #[tokio::test]
    async fn same_node_does_not_spend_limited_code_again() {
        let w = world().await;
        let accounts = SqliteAccountStore::new(w.pool.clone());
        let account = accounts
            .create(
                crate::account::Account {
                    id: Uuid::new_v4(),
                    username: "already-linked".into(),
                    role: Role::Member,
                    created_at: 10,
                    deleted_at: None,
                    metadata: None,
                },
                ROOT_GRANTOR,
            )
            .await
            .unwrap();
        w.devices
            .link_device(account.id, &node('b'), None, 11)
            .await
            .unwrap();
        w.invites
            .create_pairing_code(Role::Admin, 1, "234567", 10)
            .await
            .unwrap();
        let desk = PairingDesk::new(&w.invites, &w.devices, &w.auth);
        let first = desk
            .pair(&node('b'), "234567", "first-player", 20)
            .await
            .unwrap();
        assert!(first.spent_admin_bootstrap);
        let second = desk
            .pair(&node('b'), "234567", "ignored-name", 21)
            .await
            .unwrap();
        assert_eq!(first.account.id, second.account.id);
        assert_eq!(
            w.invites.check_code("234567", 22).await.unwrap().use_count,
            0
        );
    }

    #[tokio::test]
    async fn taken_username_is_distinct_from_invalid_code() {
        let w = world().await;
        w.invites
            .create_pairing_code(Role::Member, 0, "345678", 10)
            .await
            .unwrap();
        let desk = PairingDesk::new(&w.invites, &w.devices, &w.auth);
        assert!(matches!(
            desk.pair(&node('c'), "345678", "freqroot", 20).await,
            Err(PairRefusal::UsernameTaken)
        ));
    }

    #[tokio::test]
    async fn used_up_code_is_invalid_and_device_link_failure_propagates() {
        let w = world().await;
        w.invites
            .create_pairing_code(Role::Member, 1, "456789", 10)
            .await
            .unwrap();
        let desk = PairingDesk::new(&w.invites, &w.devices, &w.auth);
        let first = desk
            .pair(&node('d'), "456789", "player-one", 20)
            .await
            .unwrap();
        assert!(matches!(
            desk.pair(&node('e'), "456789", "player-two", 21).await,
            Err(PairRefusal::InvalidCode)
        ));
        w.invites
            .create_pairing_code(Role::Member, 0, "567890", 10)
            .await
            .unwrap();
        w.devices
            .remove_device(first.account.id, &node('d'), 21)
            .await
            .unwrap();
        assert!(matches!(
            desk.pair(&node('d'), "567890", "player-three", 22).await,
            Err(PairRefusal::Store(_))
        ));
    }

    #[tokio::test]
    async fn bootstrap_flag_and_current_code_follow_device_presence() {
        let w = world().await;
        let desk = PairingDesk::new(&w.invites, &w.devices, &w.auth);
        let bootstrap = desk.current_code(None, 9).await.unwrap();
        assert_eq!(bootstrap.grants_role, Role::Admin);
        assert_eq!(bootstrap.max_uses, 1);
        assert_eq!(bootstrap.code.len(), 6);
        assert!(bootstrap.code.chars().all(|c| c.is_ascii_digit()));

        let w = world().await;
        w.invites
            .create_pairing_code(Role::Admin, 1, "bootstrap", 10)
            .await
            .unwrap();
        let desk = PairingDesk::new(&w.invites, &w.devices, &w.auth);
        let paired = desk
            .pair(&node('a'), "bootstrap", "admin-player", 20)
            .await
            .unwrap();
        assert!(paired.spent_admin_bootstrap);
        assert_eq!(paired.grants_role, Role::Admin);

        let current = desk.current_code(None, 30).await.unwrap();
        assert_eq!(current.grants_role, Role::Member);
        assert_eq!(current.max_uses, 0);

        let hint = desk.current_code(Some(&current.code), 31).await.unwrap();
        assert_eq!(hint.code, current.code);
    }

    #[tokio::test]
    async fn bootstrap_flag_is_false_for_other_roles_and_quotas() {
        let w = world().await;
        w.invites
            .create_pairing_code(Role::Admin, 0, "admin-unlimited", 10)
            .await
            .unwrap();
        w.invites
            .create_pairing_code(Role::Member, 1, "member-single", 10)
            .await
            .unwrap();
        let desk = PairingDesk::new(&w.invites, &w.devices, &w.auth);
        assert!(
            !desk
                .pair(&node('b'), "admin-unlimited", "admin-unlimited", 20)
                .await
                .unwrap()
                .spent_admin_bootstrap
        );
        assert!(
            !desk
                .pair(&node('c'), "member-single", "member-single", 20)
                .await
                .unwrap()
                .spent_admin_bootstrap
        );
    }

    #[tokio::test]
    async fn code_check_store_failure_is_not_an_invalid_code_or_a_new_hint() {
        let w = world().await;
        let desk = PairingDesk::new(&w.invites, &w.devices, &w.auth);
        assert!(matches!(
            desk.pair(&node('a'), "unknown", "someone", 20).await,
            Err(PairRefusal::InvalidCode)
        ));
        w.pool.close().await;
        assert!(matches!(
            desk.pair(&node('a'), "unknown", "someone", 20).await,
            Err(PairRefusal::Store(StoreError::Database(_)))
        ));
        assert!(matches!(
            desk.current_code(Some("unknown"), 20).await,
            Err(StoreError::Database(_))
        ));
    }
}
