//! checked invite operations over the invite and account tables.

use async_trait::async_trait;
use sqlx::SqliteConnection;
use uuid::Uuid;

use super::super::policy::InviteAvailability;
use super::super::store::{
    InviteCode, InviteCodeType, InviteManagementError, InviteStore, ManagedInviteStore, NewInvite,
    NewResourceInvite, RedeemedInvite, ACCOUNT_LINK_TTL_SECS,
};
use super::{create_on, find_on, redeem_on, resource, SqliteInviteStore};
use crate::account::sqlite::admin::register_on;
use crate::account::sqlite::get_on;
use crate::account::Account;
use crate::acl::{Resource, Role};
use crate::device::sqlite::SqliteDeviceStore;
use crate::device::ManagedDeviceStore;
use crate::error::StoreError;
use crate::identity::DeviceNode;

fn store(error: sqlx::Error) -> InviteManagementError {
    InviteManagementError::Store(error.into())
}

async fn active_account(
    connection: &mut SqliteConnection,
    id: Uuid,
) -> Result<Option<Account>, InviteManagementError> {
    Ok(get_on(connection, id)
        .await?
        .filter(|account| account.deleted_at.is_none()))
}

/// the live admin behind an authenticated actor; anyone else is not authorized.
async fn admin_actor(
    connection: &mut SqliteConnection,
    actor: Uuid,
) -> Result<Account, InviteManagementError> {
    active_account(connection, actor)
        .await?
        .filter(|account| account.role >= Role::Admin)
        .ok_or(InviteManagementError::NotAuthorized)
}

fn new_link(target: Uuid, code: &str, now: i64) -> InviteCode {
    InviteCode {
        id: Uuid::new_v4(),
        code: code.to_string(),
        code_type: InviteCodeType::AccountLink,
        grants_role: Role::Member,
        link_for_user_id: Some(target),
        link_expires_at: Some(now + ACCOUNT_LINK_TTL_SECS),
        created_at: now,
        used_at: None,
        used_by: None,
        is_active: true,
        max_uses: 1,
        use_count: 0,
        resource: None,
        recipient: None,
    }
}

async fn insert_one(
    pool: &sqlx::SqlitePool,
    invite: InviteCode,
) -> Result<InviteCode, InviteManagementError> {
    let mut connection = pool.acquire().await.map_err(store)?;
    Ok(create_on(&mut connection, &invite).await?)
}

#[async_trait]
impl ManagedInviteStore for SqliteInviteStore {
    async fn create_as(
        &self,
        actor: Uuid,
        invite: &NewInvite,
        codes: &[String],
        now: i64,
    ) -> Result<Vec<InviteCode>, InviteManagementError> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(store)?;
        admin_actor(&mut tx, actor).await?;
        if !invite.grants_role.is_assignable() {
            return Err(InviteManagementError::RootNotGrantable);
        }
        match (invite.code_type, invite.link_for_user_id) {
            (InviteCodeType::AccountLink, Some(target)) => {
                let account = active_account(&mut tx, target)
                    .await?
                    .ok_or(InviteManagementError::AccountNotFound)?;
                if account.role == Role::Root {
                    return Err(InviteManagementError::LinkForRoot);
                }
            }
            (InviteCodeType::Invite, None) => {}
            _ => return Err(InviteManagementError::InvalidLinkTarget),
        }
        let mut created = Vec::with_capacity(codes.len());
        for code in codes {
            let row = InviteCode {
                id: Uuid::new_v4(),
                code: code.clone(),
                code_type: invite.code_type,
                grants_role: invite.grants_role,
                link_for_user_id: invite.link_for_user_id,
                link_expires_at: invite.expires_hours.map(|hours| now + hours * 3600),
                created_at: now,
                used_at: None,
                used_by: None,
                is_active: true,
                max_uses: invite.max_uses,
                use_count: 0,
                resource: None,
                recipient: None,
            };
            created.push(create_on(&mut tx, &row).await?);
        }
        tx.commit().await.map_err(store)?;
        Ok(created)
    }

    async fn create_self_link(
        &self,
        actor: Uuid,
        code: &str,
        now: i64,
    ) -> Result<InviteCode, InviteManagementError> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(store)?;
        let account = active_account(&mut tx, actor)
            .await?
            .ok_or(InviteManagementError::NotAuthorized)?;
        if account.role == Role::Root {
            return Err(InviteManagementError::LinkForRoot);
        }
        let created = create_on(&mut tx, &new_link(actor, code, now)).await?;
        tx.commit().await.map_err(store)?;
        Ok(created)
    }

    async fn create_link_for_setup(
        &self,
        target: Uuid,
        code: &str,
        now: i64,
    ) -> Result<InviteCode, InviteManagementError> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(store)?;
        active_account(&mut tx, target)
            .await?
            .ok_or(InviteManagementError::AccountNotFound)?;
        let created = create_on(&mut tx, &new_link(target, code, now)).await?;
        tx.commit().await.map_err(store)?;
        Ok(created)
    }

    async fn create_pairing_code(
        &self,
        grants_role: Role,
        max_uses: i64,
        code: &str,
        now: i64,
    ) -> Result<InviteCode, InviteManagementError> {
        if !grants_role.is_assignable() {
            return Err(InviteManagementError::RootNotGrantable);
        }
        insert_one(
            &self.pool,
            InviteCode {
                id: Uuid::new_v4(),
                code: code.to_string(),
                code_type: InviteCodeType::Invite,
                grants_role,
                link_for_user_id: None,
                link_expires_at: None,
                created_at: now,
                used_at: None,
                used_by: None,
                is_active: true,
                max_uses,
                use_count: 0,
                resource: None,
                recipient: None,
            },
        )
        .await
    }

    async fn list_as(
        &self,
        actor: Uuid,
        active_only: bool,
    ) -> Result<Vec<InviteCode>, InviteManagementError> {
        let mut connection = self.pool.acquire().await.map_err(store)?;
        admin_actor(&mut connection, actor).await?;
        drop(connection);
        Ok(if active_only {
            self.list_active().await?
        } else {
            self.list_all().await?
        })
    }

    async fn deactivate_as(&self, actor: Uuid, code: &str) -> Result<(), InviteManagementError> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(store)?;
        admin_actor(&mut tx, actor).await?;
        sqlx::query("UPDATE invite_codez SET is_active = 0 WHERE code = ?1 AND resource IS NULL")
            .bind(code)
            .execute(&mut *tx)
            .await
            .map_err(store)?;
        tx.commit().await.map_err(store)
    }

    async fn deactivate_all_unused_as(&self, actor: Uuid) -> Result<u64, InviteManagementError> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(store)?;
        admin_actor(&mut tx, actor).await?;
        let affected = sqlx::query(
            "UPDATE invite_codez SET is_active = 0 \
             WHERE is_active = 1 AND use_count = 0 AND resource IS NULL",
        )
        .execute(&mut *tx)
        .await
        .map_err(store)?
        .rows_affected();
        tx.commit().await.map_err(store)?;
        Ok(affected)
    }

    async fn update_role_as(
        &self,
        actor: Uuid,
        code: &str,
        role: Role,
    ) -> Result<InviteCode, InviteManagementError> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(store)?;
        admin_actor(&mut tx, actor).await?;
        if !role.is_assignable() {
            return Err(InviteManagementError::RootNotGrantable);
        }
        sqlx::query(
            "UPDATE invite_codez SET grants_role = ?1 \
             WHERE code = ?2 AND is_active = 1 AND use_count = 0 AND resource IS NULL",
        )
        .bind(role.as_str())
        .bind(code)
        .execute(&mut *tx)
        .await
        .map_err(store)?;
        tx.commit().await.map_err(store)?;
        self.find_by_code(code)
            .await?
            .ok_or(InviteManagementError::InviteNotFound)
    }

    async fn register_with_invite(
        &self,
        code: &str,
        username: &str,
        now: i64,
    ) -> Result<Account, InviteManagementError> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(store)?;
        let invite = find_on(&mut tx, code)
            .await?
            .ok_or(InviteManagementError::InviteNotFound)?;
        match invite.availability(now) {
            InviteAvailability::Available => {}
            unavailable => return Err(InviteManagementError::Unavailable(unavailable)),
        }
        if invite.code_type != InviteCodeType::Invite {
            return Err(InviteManagementError::NotRegistrationCode);
        }
        let account = register_on(&mut tx, username, invite.grants_role, now).await?;
        redeem_on(&mut tx, code, account.id, now).await?;
        tx.commit().await.map_err(store)?;
        Ok(account)
    }

    async fn check_code(&self, code: &str, now: i64) -> Result<InviteCode, InviteManagementError> {
        let invite = self
            .find_by_code(code)
            .await?
            .ok_or(InviteManagementError::InviteNotFound)?;
        match invite.availability(now) {
            InviteAvailability::Available => Ok(invite),
            unavailable => Err(InviteManagementError::Unavailable(unavailable)),
        }
    }

    async fn redeem_code(
        &self,
        code: &str,
        username: Option<&str>,
        node_id: Option<&str>,
        now: i64,
    ) -> Result<RedeemedInvite, InviteManagementError> {
        let invite = self.check_code(code, now).await?;
        if invite.is_account_link() {
            let target = invite
                .link_for_user_id
                .ok_or(InviteManagementError::InvalidLinkTarget)?;
            let account = self.redeem_link(code, target, node_id, now).await?;
            return Ok(RedeemedInvite {
                account,
                account_link: true,
            });
        }
        let username = username.ok_or(InviteManagementError::UsernameRequired)?;
        let account = self.register_with_invite(code, username, now).await?;
        if let Some(node_id) = node_id {
            // the account exists either way; a node that cannot be linked
            // (already held by someone else) just is not linked.
            let _ = SqliteDeviceStore::new(self.pool.clone())
                .link_device(account.id, node_id, None, now)
                .await;
        }
        Ok(RedeemedInvite {
            account,
            account_link: false,
        })
    }

    async fn redeem_link(
        &self,
        code: &str,
        account: Uuid,
        node_id: Option<&str>,
        now: i64,
    ) -> Result<Account, InviteManagementError> {
        let found = {
            let mut connection = self.pool.acquire().await.map_err(store)?;
            active_account(&mut connection, account)
                .await?
                .ok_or(InviteManagementError::AccountNotFound)?
        };
        let device = node_id.map(|node_id| DeviceNode {
            identity_id: account,
            node_id: node_id.to_string(),
            instance_name: None,
            created_at: now,
            last_seen_at: now,
            deleted_at: None,
        });
        self.redeem_account_link(code, account, device, now)
            .await
            .map_err(|error| match error {
                StoreError::Conflict(reason) => InviteManagementError::LinkConflict(reason),
                other => other.into(),
            })?;
        Ok(found)
    }

    async fn create_for_resource_as(
        &self,
        actor: Uuid,
        target: &Resource,
        invite: &NewResourceInvite,
        codes: &[String],
        now: i64,
    ) -> Result<Vec<InviteCode>, InviteManagementError> {
        resource::create(&self.pool, actor, target, invite, codes, now).await
    }

    async fn list_for_resource_as(
        &self,
        actor: Uuid,
        target: &Resource,
        now: i64,
    ) -> Result<Vec<InviteCode>, InviteManagementError> {
        resource::list(&self.pool, actor, target, now).await
    }

    async fn deactivate_for_resource_as(
        &self,
        actor: Uuid,
        target: &Resource,
        code: &str,
        now: i64,
    ) -> Result<(), InviteManagementError> {
        resource::deactivate(&self.pool, actor, target, code, now).await
    }

    async fn update_role_for_resource_as(
        &self,
        actor: Uuid,
        target: &Resource,
        code: &str,
        role: Role,
        now: i64,
    ) -> Result<InviteCode, InviteManagementError> {
        resource::update_role(&self.pool, actor, target, code, role, now).await
    }
}

#[cfg(test)]
mod tests;
