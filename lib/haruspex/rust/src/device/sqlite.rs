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
        if !request.role.is_assignable() {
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
mod tests;
