//! checked invite operations over the invite and account tables.

use async_trait::async_trait;
use sqlx::SqliteConnection;
use uuid::Uuid;

use super::policy::InviteAvailability;
use super::sqlite::{create_on, find_on, redeem_on, SqliteInviteStore};
use super::store::{
    InviteCode, InviteCodeType, InviteManagementError, InviteStore, ManagedInviteStore, NewInvite,
    ACCOUNT_LINK_TTL_SECS,
};
use crate::account::admin::register_on;
use crate::account::sqlite::get_on;
use crate::account::Account;
use crate::acl::Role;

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
        if invite.grants_role == Role::Root {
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
        if grants_role == Role::Root {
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
        sqlx::query("UPDATE invite_codez SET is_active = 0 WHERE code = ?1")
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
            "UPDATE invite_codez SET is_active = 0 WHERE is_active = 1 AND use_count = 0",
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
        if role == Role::Root {
            return Err(InviteManagementError::RootNotGrantable);
        }
        sqlx::query(
            "UPDATE invite_codez SET grants_role = ?1 \
             WHERE code = ?2 AND is_active = 1 AND use_count = 0",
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
        if invite.is_account_link() {
            return Err(InviteManagementError::NotRegistrationCode);
        }
        let account = register_on(&mut tx, username, invite.grants_role, now).await?;
        redeem_on(&mut tx, code, account.id, now).await?;
        tx.commit().await.map_err(store)?;
        Ok(account)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::sqlite::SqliteAccountStore;
    use crate::account::{AccountManagementError, AccountStore, ManagedAccountStore, ROOT_GRANTOR};
    use crate::invite::policy::InviteAvailability;
    use sqlx::SqlitePool;

    struct World {
        invites: SqliteInviteStore,
        root: Account,
        admin: Account,
        member: Account,
    }

    async fn world() -> World {
        let pool: SqlitePool = crate::sqlite::test_pool().await;
        let accounts = SqliteAccountStore::new(pool.clone());
        let root = accounts.bootstrap_root("freqroot", 1).await.unwrap();
        let mut made = Vec::new();
        for (name, role) in [("alice", Role::Admin), ("bob", Role::Member)] {
            made.push(
                accounts
                    .create(
                        Account {
                            id: Uuid::new_v4(),
                            username: name.into(),
                            role,
                            created_at: 2,
                            deleted_at: None,
                            metadata: None,
                        },
                        ROOT_GRANTOR,
                    )
                    .await
                    .unwrap(),
            );
        }
        let member = made.pop().unwrap();
        let admin = made.pop().unwrap();
        World {
            invites: SqliteInviteStore::new(pool),
            root,
            admin,
            member,
        }
    }

    fn spec(role: Role) -> NewInvite {
        NewInvite {
            code_type: InviteCodeType::Invite,
            grants_role: role,
            link_for_user_id: None,
            expires_hours: None,
            max_uses: 1,
        }
    }

    fn codes(names: &[&str]) -> Vec<String> {
        names.iter().map(|name| name.to_string()).collect()
    }

    #[tokio::test]
    async fn only_admins_create_list_deactivate_and_retarget_codes() {
        let w = world().await;
        let made = w
            .invites
            .create_as(w.admin.id, &spec(Role::Member), &codes(&["a-1", "b-2"]), 10)
            .await
            .unwrap();
        assert_eq!(made.len(), 2);
        assert_eq!(made[0].link_expires_at, None);

        for actor in [w.member.id, Uuid::new_v4()] {
            assert!(matches!(
                w.invites
                    .create_as(actor, &spec(Role::Member), &codes(&["c-3"]), 10)
                    .await,
                Err(InviteManagementError::NotAuthorized)
            ));
            assert!(matches!(
                w.invites.list_as(actor, false).await,
                Err(InviteManagementError::NotAuthorized)
            ));
            assert!(matches!(
                w.invites.deactivate_as(actor, "a-1").await,
                Err(InviteManagementError::NotAuthorized)
            ));
            assert!(matches!(
                w.invites.deactivate_all_unused_as(actor).await,
                Err(InviteManagementError::NotAuthorized)
            ));
            assert!(matches!(
                w.invites.update_role_as(actor, "a-1", Role::Viewer).await,
                Err(InviteManagementError::NotAuthorized)
            ));
        }
        assert!(w.invites.find_by_code("c-3").await.unwrap().is_none());

        assert_eq!(w.invites.list_as(w.root.id, false).await.unwrap().len(), 2);
        let updated = w
            .invites
            .update_role_as(w.admin.id, "a-1", Role::Viewer)
            .await
            .unwrap();
        assert_eq!(updated.grants_role, Role::Viewer);
        w.invites.deactivate_as(w.admin.id, "a-1").await.unwrap();
        assert_eq!(w.invites.list_as(w.admin.id, true).await.unwrap().len(), 1);
        assert_eq!(
            w.invites
                .deactivate_all_unused_as(w.admin.id)
                .await
                .unwrap(),
            1
        );
        w.invites
            .deactivate_as(w.admin.id, "does-not-exist")
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn a_deleted_admin_is_not_authorized() {
        let w = world().await;
        sqlx::query("UPDATE identityz SET deleted_at = 5 WHERE id = ?1")
            .bind(w.admin.id.to_string())
            .execute(&w.invites.pool)
            .await
            .unwrap();
        assert!(matches!(
            w.invites
                .create_as(w.admin.id, &spec(Role::Member), &codes(&["x"]), 10)
                .await,
            Err(InviteManagementError::NotAuthorized)
        ));
    }

    #[tokio::test]
    async fn the_root_role_is_never_granted_by_a_code() {
        let w = world().await;
        assert!(matches!(
            w.invites
                .create_as(w.root.id, &spec(Role::Root), &codes(&["r"]), 10)
                .await,
            Err(InviteManagementError::RootNotGrantable)
        ));
        w.invites
            .create_as(w.admin.id, &spec(Role::Member), &codes(&["m"]), 10)
            .await
            .unwrap();
        assert!(matches!(
            w.invites.update_role_as(w.admin.id, "m", Role::Root).await,
            Err(InviteManagementError::RootNotGrantable)
        ));
        assert!(matches!(
            w.invites.create_pairing_code(Role::Root, 1, "p", 10).await,
            Err(InviteManagementError::RootNotGrantable)
        ));
        assert!(w.invites.find_by_code("r").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn account_link_codes_need_an_active_non_root_target() {
        let w = world().await;
        let link = |target: Option<Uuid>| NewInvite {
            code_type: InviteCodeType::AccountLink,
            link_for_user_id: target,
            expires_hours: Some(24),
            ..spec(Role::Member)
        };
        let made = w
            .invites
            .create_as(w.admin.id, &link(Some(w.member.id)), &codes(&["l"]), 100)
            .await
            .unwrap();
        assert_eq!(made[0].link_for_user_id, Some(w.member.id));
        assert_eq!(made[0].link_expires_at, Some(100 + 24 * 3600));

        assert!(matches!(
            w.invites
                .create_as(w.admin.id, &link(Some(w.root.id)), &codes(&["lr"]), 100)
                .await,
            Err(InviteManagementError::LinkForRoot)
        ));
        assert!(matches!(
            w.invites
                .create_as(
                    w.admin.id,
                    &link(Some(Uuid::new_v4())),
                    &codes(&["ln"]),
                    100
                )
                .await,
            Err(InviteManagementError::AccountNotFound)
        ));
        assert!(matches!(
            w.invites
                .create_as(w.admin.id, &link(None), &codes(&["lx"]), 100)
                .await,
            Err(InviteManagementError::InvalidLinkTarget)
        ));
        let invite_with_target = NewInvite {
            link_for_user_id: Some(w.member.id),
            ..spec(Role::Member)
        };
        assert!(matches!(
            w.invites
                .create_as(w.admin.id, &invite_with_target, &codes(&["ly"]), 100)
                .await,
            Err(InviteManagementError::InvalidLinkTarget)
        ));
    }

    #[tokio::test]
    async fn a_batch_is_all_or_nothing() {
        let w = world().await;
        w.invites
            .create_as(w.admin.id, &spec(Role::Member), &codes(&["dup"]), 10)
            .await
            .unwrap();
        let result = w
            .invites
            .create_as(w.admin.id, &spec(Role::Member), &codes(&["new", "dup"]), 10)
            .await;
        assert!(matches!(result, Err(InviteManagementError::Store(_))));
        assert!(w.invites.find_by_code("new").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn self_links_last_an_hour_and_are_not_for_root() {
        let w = world().await;
        let link = w
            .invites
            .create_self_link(w.member.id, "me", 1000)
            .await
            .unwrap();
        assert_eq!(link.link_for_user_id, Some(w.member.id));
        assert_eq!(link.code_type, InviteCodeType::AccountLink);
        assert_eq!(
            link.availability(1000 + 3600),
            InviteAvailability::Available
        );
        assert_eq!(link.availability(1000 + 3601), InviteAvailability::Expired);
        assert!(matches!(
            w.invites.create_self_link(w.root.id, "rt", 1000).await,
            Err(InviteManagementError::LinkForRoot)
        ));
        assert!(matches!(
            w.invites
                .create_self_link(Uuid::new_v4(), "ghost", 1000)
                .await,
            Err(InviteManagementError::NotAuthorized)
        ));
    }

    #[tokio::test]
    async fn setup_links_work_for_root_but_not_for_missing_accounts() {
        let w = world().await;
        let link = w
            .invites
            .create_link_for_setup(w.root.id, "setup", 50)
            .await
            .unwrap();
        assert_eq!(link.link_for_user_id, Some(w.root.id));
        assert!(matches!(
            w.invites
                .create_link_for_setup(Uuid::new_v4(), "none", 50)
                .await,
            Err(InviteManagementError::AccountNotFound)
        ));
    }

    #[tokio::test]
    async fn registering_with_a_code_creates_the_account_and_spends_the_code_together() {
        let w = world().await;
        w.invites
            .create_as(w.admin.id, &spec(Role::Viewer), &codes(&["once"]), 10)
            .await
            .unwrap();

        let account = w
            .invites
            .register_with_invite("once", "newbie", 20)
            .await
            .unwrap();
        assert_eq!(account.username, "newbie");
        assert_eq!(account.role, Role::Viewer);
        let spent = w.invites.find_by_code("once").await.unwrap().unwrap();
        assert_eq!(spent.use_count, 1);
        assert_eq!(spent.used_by, Some(account.id));

        assert!(matches!(
            w.invites.register_with_invite("once", "second", 21).await,
            Err(InviteManagementError::Unavailable(
                InviteAvailability::Exhausted
            ))
        ));
        let accounts = crate::account::sqlite::SqliteAccountStore::new(w.invites.pool.clone());
        assert!(accounts.find_by_username("second").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn a_failed_registration_leaves_the_code_unspent() {
        let w = world().await;
        w.invites
            .create_as(w.admin.id, &spec(Role::Member), &codes(&["keep"]), 10)
            .await
            .unwrap();
        assert!(matches!(
            w.invites.register_with_invite("keep", "alice", 20).await,
            Err(InviteManagementError::Account(
                AccountManagementError::UsernameTaken
            ))
        ));
        assert!(matches!(
            w.invites.register_with_invite("keep", "-bad", 20).await,
            Err(InviteManagementError::Account(
                AccountManagementError::InvalidUsername(_)
            ))
        ));
        assert_eq!(
            w.invites
                .find_by_code("keep")
                .await
                .unwrap()
                .unwrap()
                .use_count,
            0
        );
        w.invites
            .register_with_invite("keep", "fresh", 20)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn registration_refuses_unknown_retired_expired_and_link_codes() {
        let w = world().await;
        assert!(matches!(
            w.invites.register_with_invite("nope", "someone", 20).await,
            Err(InviteManagementError::InviteNotFound)
        ));
        w.invites
            .create_as(w.admin.id, &spec(Role::Member), &codes(&["retired"]), 10)
            .await
            .unwrap();
        w.invites
            .deactivate_as(w.admin.id, "retired")
            .await
            .unwrap();
        assert!(matches!(
            w.invites
                .register_with_invite("retired", "someone", 20)
                .await,
            Err(InviteManagementError::Unavailable(
                InviteAvailability::Inactive
            ))
        ));
        let link = w
            .invites
            .create_self_link(w.member.id, "link", 100)
            .await
            .unwrap();
        assert!(matches!(
            w.invites.register_with_invite("link", "someone", 101).await,
            Err(InviteManagementError::NotRegistrationCode)
        ));
        assert!(matches!(
            w.invites
                .register_with_invite("link", "someone", link.link_expires_at.unwrap() + 1)
                .await,
            Err(InviteManagementError::Unavailable(
                InviteAvailability::Expired
            ))
        ));
    }

    #[tokio::test]
    async fn pairing_codes_need_no_actor_and_honour_max_uses() {
        let w = world().await;
        let code = w
            .invites
            .create_pairing_code(Role::Viewer, 0, "123456", 10)
            .await
            .unwrap();
        assert_eq!(code.grants_role, Role::Viewer);
        assert_eq!(code.max_uses, 0);
        assert!(code.is_valid_for_use(10_000_000));
    }
}
