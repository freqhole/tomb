//! sqlite-backed `ManagedDeviceStore`.

use async_trait::async_trait;
use sqlx::{SqliteConnection, SqlitePool};
use uuid::Uuid;

use super::store::{
    AllowDevice, AllowTarget, AllowedDevice, DeviceManagementError, DeviceWithAccount,
    ManagedDeviceStore,
};
use crate::account::sqlite::admin::register_on;
use crate::account::sqlite::get_on;
use crate::account::Account;
use crate::acl::Role;
use crate::error::StoreError;
use crate::identity::sqlite::{add_device_on, SqliteIdentityStore};
use crate::identity::{DeviceManagementStore, DeviceNode};

pub struct SqliteDeviceStore {
    pool: SqlitePool,
}

impl SqliteDeviceStore {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }

    fn identities(&self) -> SqliteIdentityStore {
        SqliteIdentityStore::new(self.pool.clone())
    }
}

fn store(error: sqlx::Error) -> DeviceManagementError {
    DeviceManagementError::Store(error.into())
}

#[derive(sqlx::FromRow)]
struct DeviceRow {
    identity_id: String,
    node_id: String,
    instance_name: Option<String>,
    created_at: Option<i64>,
    last_seen_at: i64,
    deleted_at: Option<i64>,
}

impl TryFrom<DeviceRow> for DeviceNode {
    type Error = StoreError;

    fn try_from(row: DeviceRow) -> Result<Self, Self::Error> {
        Ok(DeviceNode {
            identity_id: Uuid::parse_str(&row.identity_id)
                .map_err(|e| StoreError::Conflict(format!("invalid identity id: {e}")))?,
            node_id: row.node_id,
            instance_name: row.instance_name,
            created_at: row.created_at.unwrap_or(row.last_seen_at),
            last_seen_at: row.last_seen_at,
            deleted_at: row.deleted_at,
        })
    }
}

#[derive(sqlx::FromRow)]
struct DeviceWithAccountRow {
    identity_id: String,
    node_id: String,
    instance_name: Option<String>,
    created_at: Option<i64>,
    last_seen_at: i64,
    deleted_at: Option<i64>,
    username: Option<String>,
    role: String,
    account_deleted_at: Option<i64>,
}

impl TryFrom<DeviceWithAccountRow> for DeviceWithAccount {
    type Error = StoreError;

    fn try_from(row: DeviceWithAccountRow) -> Result<Self, Self::Error> {
        let role = Role::parse(&row.role)
            .ok_or_else(|| StoreError::Conflict(format!("invalid role: {}", row.role)))?;
        Ok(DeviceWithAccount {
            device: DeviceNode::try_from(DeviceRow {
                identity_id: row.identity_id,
                node_id: row.node_id,
                instance_name: row.instance_name,
                created_at: row.created_at,
                last_seen_at: row.last_seen_at,
                deleted_at: row.deleted_at,
            })?,
            username: row.username.unwrap_or_default(),
            role,
            account_deleted_at: row.account_deleted_at,
        })
    }
}

/// the account behind `id`, if it exists and is not deleted.
async fn active_account(
    connection: &mut SqliteConnection,
    id: Uuid,
) -> Result<Account, DeviceManagementError> {
    let account = get_on(connection, id)
        .await?
        .ok_or(DeviceManagementError::AccountNotFound)?;
    if account.deleted_at.is_some() {
        return Err(DeviceManagementError::AccountDeleted);
    }
    Ok(account)
}

/// an active account an admin may hand a device to: not the root account.
pub(crate) async fn assignable_account(
    connection: &mut SqliteConnection,
    id: Uuid,
) -> Result<Account, DeviceManagementError> {
    let account = active_account(connection, id).await?;
    if account.role == Role::Root {
        return Err(DeviceManagementError::RootProtected);
    }
    Ok(account)
}

/// the row for a node, whoever holds it and whether or not it is deleted.
pub(crate) async fn find_device(
    connection: &mut SqliteConnection,
    node_id: &str,
) -> Result<Option<DeviceNode>, DeviceManagementError> {
    let row: Option<DeviceRow> = sqlx::query_as(
        "SELECT identity_id, node_id, instance_name, created_at, last_seen_at, deleted_at \
         FROM device_nodez WHERE node_id = ?1",
    )
    .bind(node_id)
    .fetch_optional(connection)
    .await
    .map_err(store)?;
    Ok(row.map(TryInto::try_into).transpose()?)
}

pub(crate) async fn link_on(
    connection: &mut SqliteConnection,
    account: Uuid,
    node_id: &str,
    instance_name: Option<&str>,
    now: i64,
) -> Result<DeviceNode, DeviceManagementError> {
    if find_device(connection, node_id)
        .await?
        .is_some_and(|device| device.identity_id != account)
    {
        return Err(DeviceManagementError::NodeAlreadyRegistered);
    }
    Ok(add_device_on(
        connection,
        DeviceNode {
            identity_id: account,
            node_id: node_id.to_string(),
            instance_name: instance_name.map(str::to_string),
            created_at: now,
            last_seen_at: now,
            deleted_at: None,
        },
    )
    .await?)
}

fn is_node_id(node_id: &str) -> bool {
    node_id.len() == 64 && node_id.chars().all(|c| c.is_ascii_hexdigit())
}

#[async_trait]
impl ManagedDeviceStore for SqliteDeviceStore {
    async fn link_device(
        &self,
        account: Uuid,
        node_id: &str,
        instance_name: Option<&str>,
        now: i64,
    ) -> Result<DeviceNode, DeviceManagementError> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(store)?;
        active_account(&mut tx, account).await?;
        let device = link_on(&mut tx, account, node_id, instance_name, now).await?;
        tx.commit().await.map_err(store)?;
        Ok(device)
    }

    async fn assign_device(
        &self,
        account: Uuid,
        node_id: &str,
        instance_name: Option<&str>,
        now: i64,
    ) -> Result<DeviceNode, DeviceManagementError> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(store)?;
        assignable_account(&mut tx, account).await?;
        let device = link_on(&mut tx, account, node_id, instance_name, now).await?;
        tx.commit().await.map_err(store)?;
        Ok(device)
    }

    async fn reassign_device(
        &self,
        node_id: &str,
        account: Uuid,
    ) -> Result<(), DeviceManagementError> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(store)?;
        assignable_account(&mut tx, account).await?;
        let moved = sqlx::query(
            "UPDATE device_nodez SET identity_id = ?1, deleted_at = NULL WHERE node_id = ?2",
        )
        .bind(account.to_string())
        .bind(node_id)
        .execute(&mut *tx)
        .await
        .map_err(store)?;
        if moved.rows_affected() == 0 {
            return Err(DeviceManagementError::DeviceNotFound);
        }
        tx.commit().await.map_err(store)
    }

    async fn allow_device(
        &self,
        request: &AllowDevice,
        now: i64,
    ) -> Result<AllowedDevice, DeviceManagementError> {
        if !is_node_id(&request.node_id) {
            return Err(DeviceManagementError::InvalidNodeId);
        }
        if request.role == Role::Root {
            return Err(DeviceManagementError::RootNotGrantable);
        }
        let node_id = request.node_id.as_str();
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(store)?;
        let (account, created_account) = match &request.target {
            AllowTarget::Account(id) => (assignable_account(&mut tx, *id).await?, false),
            AllowTarget::OwnerOrNew { username } => {
                let held = find_device(&mut tx, node_id).await?;
                let owner = match held.as_ref().filter(|device| device.deleted_at.is_none()) {
                    Some(device) => get_on(&mut tx, device.identity_id)
                        .await?
                        .filter(|account| account.deleted_at.is_none()),
                    None => None,
                };
                match (owner, held) {
                    (Some(owner), _) => {
                        if owner.role == Role::Root {
                            return Err(DeviceManagementError::RootProtected);
                        }
                        (owner, false)
                    }
                    (None, Some(_)) => return Err(DeviceManagementError::NodeAlreadyRegistered),
                    (None, None) => {
                        let username = username
                            .clone()
                            .unwrap_or_else(|| format!("peer_{}", &node_id[..8]));
                        (
                            register_on(&mut tx, &username, request.role, now).await?,
                            true,
                        )
                    }
                }
            }
        };
        let device = link_on(&mut tx, account.id, node_id, None, now).await?;
        tx.commit().await.map_err(store)?;
        Ok(AllowedDevice {
            account,
            device,
            created_account,
        })
    }

    async fn list_for_account(
        &self,
        account: Uuid,
        include_deleted: bool,
    ) -> Result<Vec<DeviceNode>, DeviceManagementError> {
        let rows: Vec<DeviceRow> = sqlx::query_as(
            "SELECT identity_id, node_id, instance_name, created_at, last_seen_at, deleted_at \
             FROM device_nodez WHERE identity_id = ?1 AND (?2 OR deleted_at IS NULL) \
             ORDER BY last_seen_at DESC",
        )
        .bind(account.to_string())
        .bind(include_deleted)
        .fetch_all(&self.pool)
        .await
        .map_err(store)?;
        Ok(rows
            .into_iter()
            .map(TryInto::try_into)
            .collect::<Result<_, StoreError>>()?)
    }

    async fn list_all(
        &self,
        include_deleted: bool,
    ) -> Result<Vec<DeviceWithAccount>, DeviceManagementError> {
        let rows: Vec<DeviceWithAccountRow> = sqlx::query_as(
            "SELECT d.identity_id, d.node_id, d.instance_name, d.created_at, d.last_seen_at, \
                    d.deleted_at, i.username, g.role, i.deleted_at AS account_deleted_at \
             FROM device_nodez d \
             JOIN identityz i ON i.id = d.identity_id \
             JOIN role_grantz g ON g.subject_kind = 'identity' AND g.subject_id = i.id \
                 AND g.resource_kind = 'instance' AND g.resource_id = '' \
             WHERE ?1 OR (d.deleted_at IS NULL AND i.deleted_at IS NULL) \
             ORDER BY d.last_seen_at DESC, d.node_id",
        )
        .bind(include_deleted)
        .fetch_all(&self.pool)
        .await
        .map_err(store)?;
        Ok(rows
            .into_iter()
            .map(TryInto::try_into)
            .collect::<Result<_, StoreError>>()?)
    }

    async fn has_active_devices(&self) -> Result<bool, DeviceManagementError> {
        sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM device_nodez d \
             JOIN identityz i ON i.id = d.identity_id \
             JOIN role_grantz g ON g.subject_kind = 'identity' AND g.subject_id = i.id \
                 AND g.resource_kind = 'instance' AND g.resource_id = '' \
             WHERE d.deleted_at IS NULL AND i.deleted_at IS NULL)",
        )
        .fetch_one(&self.pool)
        .await
        .map_err(store)
    }

    async fn remove_device(
        &self,
        account: Uuid,
        node_id: &str,
        now: i64,
    ) -> Result<(), DeviceManagementError> {
        Ok(self
            .identities()
            .remove_owned_device(account, node_id, now)
            .await?)
    }

    async fn restore_device(
        &self,
        account: Uuid,
        node_id: &str,
    ) -> Result<(), DeviceManagementError> {
        Ok(self
            .identities()
            .restore_owned_device(account, node_id)
            .await?)
    }

    async fn delete_device(
        &self,
        account: Uuid,
        node_id: &str,
    ) -> Result<(), DeviceManagementError> {
        Ok(self
            .identities()
            .hard_delete_owned_device(account, node_id)
            .await?)
    }

    async fn delete_node(&self, node_id: &str) -> Result<u64, DeviceManagementError> {
        Ok(self
            .identities()
            .hard_delete_device_by_node(node_id)
            .await?)
    }

    async fn touch_device(&self, node_id: &str, now: i64) -> Result<(), DeviceManagementError> {
        Ok(self.identities().touch_active_device(node_id, now).await?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::sqlite::SqliteAccountStore;
    use crate::account::{AccountManagementError, AccountStore, ManagedAccountStore};

    fn node(n: char) -> String {
        n.to_string().repeat(64)
    }

    struct World {
        devices: SqliteDeviceStore,
        accounts: SqliteAccountStore,
        root: Account,
        alice: Account,
        bob: Account,
    }

    async fn world() -> World {
        let pool = crate::sqlite::test_pool().await;
        let accounts = SqliteAccountStore::new(pool.clone());
        let root = accounts.bootstrap_root("freqroot", 1).await.unwrap();
        let alice = accounts
            .create_account("alice", Role::Member, 2)
            .await
            .unwrap();
        let bob = accounts
            .create_account("bob", Role::Viewer, 3)
            .await
            .unwrap();
        World {
            devices: SqliteDeviceStore::new(pool),
            accounts,
            root,
            alice,
            bob,
        }
    }

    #[tokio::test]
    async fn linking_needs_an_active_account_and_never_steals_a_node() {
        let w = world().await;
        let device = w
            .devices
            .link_device(w.alice.id, &node('a'), Some("laptop"), 10)
            .await
            .unwrap();
        assert_eq!(device.identity_id, w.alice.id);
        assert!(matches!(
            w.devices.link_device(w.bob.id, &node('a'), None, 11).await,
            Err(DeviceManagementError::NodeAlreadyRegistered)
        ));
        assert!(matches!(
            w.devices
                .link_device(Uuid::new_v4(), &node('b'), None, 11)
                .await,
            Err(DeviceManagementError::AccountNotFound)
        ));
        w.accounts.delete_as(w.root.id, w.bob.id, 12).await.unwrap();
        assert!(matches!(
            w.devices.link_device(w.bob.id, &node('b'), None, 13).await,
            Err(DeviceManagementError::AccountDeleted)
        ));
        // the root account may hold a device when linked by trusted flows.
        w.devices
            .link_device(w.root.id, &node('c'), None, 14)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn relinking_clears_a_soft_deletion() {
        let w = world().await;
        w.devices
            .link_device(w.alice.id, &node('a'), None, 10)
            .await
            .unwrap();
        sqlx::query("UPDATE device_nodez SET deleted_at = 20")
            .execute(&w.devices.pool)
            .await
            .unwrap();
        let again = w
            .devices
            .link_device(w.alice.id, &node('a'), None, 30)
            .await
            .unwrap();
        assert_eq!(again.deleted_at, None);
    }

    #[tokio::test]
    async fn admins_cannot_assign_devices_to_root_or_deleted_accounts() {
        let w = world().await;
        assert!(matches!(
            w.devices
                .assign_device(w.root.id, &node('a'), None, 10)
                .await,
            Err(DeviceManagementError::RootProtected)
        ));
        w.accounts.delete_as(w.root.id, w.bob.id, 11).await.unwrap();
        assert!(matches!(
            w.devices
                .assign_device(w.bob.id, &node('a'), None, 12)
                .await,
            Err(DeviceManagementError::AccountDeleted)
        ));
        w.devices
            .assign_device(w.alice.id, &node('a'), None, 13)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn reassigning_moves_the_node_and_restores_it() {
        let w = world().await;
        w.devices
            .link_device(w.alice.id, &node('a'), None, 10)
            .await
            .unwrap();
        sqlx::query("UPDATE device_nodez SET deleted_at = 20")
            .execute(&w.devices.pool)
            .await
            .unwrap();
        w.devices
            .reassign_device(&node('a'), w.bob.id)
            .await
            .unwrap();
        let moved = w.devices.list_for_account(w.bob.id, false).await.unwrap();
        assert_eq!(moved.len(), 1);
        assert!(w
            .devices
            .list_for_account(w.alice.id, true)
            .await
            .unwrap()
            .is_empty());

        assert!(matches!(
            w.devices.reassign_device(&node('z'), w.bob.id).await,
            Err(DeviceManagementError::DeviceNotFound)
        ));
        assert!(matches!(
            w.devices.reassign_device(&node('a'), w.root.id).await,
            Err(DeviceManagementError::RootProtected)
        ));
    }

    #[tokio::test]
    async fn allow_creates_an_account_and_links_it_in_one_step() {
        let w = world().await;
        let request = |target| AllowDevice {
            node_id: node('a'),
            target,
            role: Role::Viewer,
        };
        let allowed = w
            .devices
            .allow_device(&request(AllowTarget::OwnerOrNew { username: None }), 10)
            .await
            .unwrap();
        assert!(allowed.created_account);
        assert_eq!(allowed.account.username, "peer_aaaaaaaa");
        assert_eq!(allowed.account.role, Role::Viewer);

        let again = w
            .devices
            .allow_device(&request(AllowTarget::OwnerOrNew { username: None }), 11)
            .await
            .unwrap();
        assert!(!again.created_account);
        assert_eq!(again.account.id, allowed.account.id);
    }

    #[tokio::test]
    async fn a_failed_allow_leaves_no_account_behind() {
        let w = world().await;
        let held = w
            .devices
            .link_device(w.alice.id, &node('a'), None, 10)
            .await
            .unwrap();
        sqlx::query("UPDATE device_nodez SET deleted_at = 20")
            .execute(&w.devices.pool)
            .await
            .unwrap();
        let request = AllowDevice {
            node_id: held.node_id.clone(),
            target: AllowTarget::OwnerOrNew {
                username: Some("newcomer".into()),
            },
            role: Role::Member,
        };
        assert!(matches!(
            w.devices.allow_device(&request, 30).await,
            Err(DeviceManagementError::NodeAlreadyRegistered)
        ));
        assert!(w
            .accounts
            .find_by_username("newcomer")
            .await
            .unwrap()
            .is_none());

        let taken = AllowDevice {
            node_id: node('b'),
            target: AllowTarget::OwnerOrNew {
                username: Some("alice".into()),
            },
            role: Role::Member,
        };
        assert!(matches!(
            w.devices.allow_device(&taken, 30).await,
            Err(DeviceManagementError::Account(
                AccountManagementError::UsernameTaken
            ))
        ));
    }

    #[tokio::test]
    async fn allow_validates_node_role_and_target() {
        let w = world().await;
        let base = AllowDevice {
            node_id: node('a'),
            target: AllowTarget::Account(w.alice.id),
            role: Role::Viewer,
        };
        assert!(matches!(
            w.devices
                .allow_device(
                    &AllowDevice {
                        node_id: "short".into(),
                        ..base.clone()
                    },
                    10
                )
                .await,
            Err(DeviceManagementError::InvalidNodeId)
        ));
        assert!(matches!(
            w.devices
                .allow_device(
                    &AllowDevice {
                        role: Role::Root,
                        ..base.clone()
                    },
                    10
                )
                .await,
            Err(DeviceManagementError::RootNotGrantable)
        ));
        assert!(matches!(
            w.devices
                .allow_device(
                    &AllowDevice {
                        target: AllowTarget::Account(w.root.id),
                        ..base.clone()
                    },
                    10
                )
                .await,
            Err(DeviceManagementError::RootProtected)
        ));
        let ok = w.devices.allow_device(&base, 10).await.unwrap();
        assert_eq!(ok.account.id, w.alice.id);
        assert!(!ok.created_account);
    }

    #[tokio::test]
    async fn listing_joins_accounts_and_respects_deletion() {
        let w = world().await;
        w.devices
            .link_device(w.alice.id, &node('a'), Some("one"), 10)
            .await
            .unwrap();
        w.devices
            .link_device(w.bob.id, &node('b'), None, 20)
            .await
            .unwrap();
        w.devices
            .link_device(w.bob.id, &node('c'), None, 30)
            .await
            .unwrap();
        sqlx::query("UPDATE device_nodez SET deleted_at = 40 WHERE node_id = ?1")
            .bind(node('c'))
            .execute(&w.devices.pool)
            .await
            .unwrap();
        w.accounts
            .delete_as(w.root.id, w.alice.id, 41)
            .await
            .unwrap();

        let active = w.devices.list_all(false).await.unwrap();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].username, "bob");
        assert_eq!(active[0].role, Role::Viewer);

        let all = w.devices.list_all(true).await.unwrap();
        assert_eq!(all.len(), 3);
        assert_eq!(all[0].device.node_id, node('c'));
        let alice_row = all.iter().find(|row| row.username == "alice").unwrap();
        assert_eq!(alice_row.account_deleted_at, Some(41));

        assert_eq!(
            w.devices
                .list_for_account(w.bob.id, false)
                .await
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            w.devices
                .list_for_account(w.bob.id, true)
                .await
                .unwrap()
                .len(),
            2
        );
    }

    #[tokio::test]
    async fn active_devices_ignore_deleted_devices_and_accounts() {
        let w = world().await;
        assert!(!w.devices.has_active_devices().await.unwrap());
        w.devices
            .link_device(w.alice.id, &node('a'), None, 10)
            .await
            .unwrap();
        assert!(w.devices.has_active_devices().await.unwrap());
        w.accounts
            .delete_as(w.root.id, w.alice.id, 11)
            .await
            .unwrap();
        assert!(!w.devices.has_active_devices().await.unwrap());
        w.accounts.restore_as(w.root.id, w.alice.id).await.unwrap();
        sqlx::query("UPDATE device_nodez SET deleted_at = 12")
            .execute(&w.devices.pool)
            .await
            .unwrap();
        assert!(!w.devices.has_active_devices().await.unwrap());
    }

    #[tokio::test]
    async fn removing_restoring_and_deleting_are_scoped_to_the_holder() {
        let w = world().await;
        let (a, b) = (node('a'), node('b'));
        w.devices
            .link_device(w.alice.id, &a, None, 10)
            .await
            .unwrap();
        w.devices.link_device(w.bob.id, &b, None, 10).await.unwrap();

        // another account's device is left alone
        w.devices.remove_device(w.alice.id, &b, 20).await.unwrap();
        assert_eq!(
            w.devices
                .list_for_account(w.bob.id, false)
                .await
                .unwrap()
                .len(),
            1
        );

        w.devices.remove_device(w.alice.id, &a, 20).await.unwrap();
        assert!(w
            .devices
            .list_for_account(w.alice.id, false)
            .await
            .unwrap()
            .is_empty());
        w.devices.restore_device(w.alice.id, &a).await.unwrap();
        assert_eq!(
            w.devices
                .list_for_account(w.alice.id, false)
                .await
                .unwrap()
                .len(),
            1
        );

        w.devices.touch_device(&a, 99).await.unwrap();
        assert_eq!(
            w.devices.list_for_account(w.alice.id, false).await.unwrap()[0].last_seen_at,
            99
        );

        w.devices.delete_device(w.bob.id, &a).await.unwrap();
        assert_eq!(
            w.devices
                .list_for_account(w.alice.id, false)
                .await
                .unwrap()
                .len(),
            1
        );
        assert_eq!(w.devices.delete_node(&a).await.unwrap(), 1);
        assert_eq!(w.devices.delete_node(&a).await.unwrap(), 0);
    }

    #[test]
    fn every_message_key_has_a_fluent_message() {
        let catalog = include_str!("../../i18n/en-US/haruspex.ftl");
        for error in [
            DeviceManagementError::AccountNotFound,
            DeviceManagementError::AccountDeleted,
            DeviceManagementError::RootProtected,
            DeviceManagementError::RootNotGrantable,
            DeviceManagementError::InvalidNodeId,
            DeviceManagementError::DeviceNotFound,
            DeviceManagementError::NodeAlreadyRegistered,
            DeviceManagementError::Store(StoreError::NotFound),
        ] {
            let key = error.message_key();
            assert!(
                catalog
                    .lines()
                    .any(|line| line.starts_with(&format!("{key} = "))),
                "missing fluent message {key}"
            );
        }
    }
}
