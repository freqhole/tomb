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
async fn redeeming_a_regular_code_creates_an_account_and_links_the_node() {
    let w = world().await;
    w.invites
        .create_as(
            w.admin.id,
            &spec(Role::Viewer),
            &codes(&["reg", "reg2"]),
            10,
        )
        .await
        .unwrap();
    assert!(matches!(
        w.invites.redeem_code("reg", None, None, 20).await,
        Err(InviteManagementError::UsernameRequired)
    ));
    let node = "c".repeat(64);
    let redeemed = w
        .invites
        .redeem_code("reg", Some("newbie"), Some(&node), 20)
        .await
        .unwrap();
    assert!(!redeemed.account_link);
    assert_eq!(redeemed.account.role, Role::Viewer);
    let devices = SqliteDeviceStore::new(w.invites.pool.clone());
    assert_eq!(
        devices
            .list_for_account(redeemed.account.id, false)
            .await
            .unwrap()
            .len(),
        1
    );

    // a node somebody else holds does not fail the registration
    let again = w
        .invites
        .redeem_code("reg2", Some("second"), Some(&node), 21)
        .await
        .unwrap();
    assert!(devices
        .list_for_account(again.account.id, false)
        .await
        .unwrap()
        .is_empty());
    assert!(matches!(
        w.invites.redeem_code("reg", Some("third"), None, 22).await,
        Err(InviteManagementError::Unavailable(
            InviteAvailability::Exhausted
        ))
    ));
}

#[tokio::test]
async fn redeeming_an_account_link_signs_in_the_account_and_links_the_device() {
    let w = world().await;
    let link = w
        .invites
        .create_self_link(w.member.id, "link", 100)
        .await
        .unwrap();
    let node = "d".repeat(64);
    let redeemed = w
        .invites
        .redeem_code("link", None, Some(&node), 101)
        .await
        .unwrap();
    assert!(redeemed.account_link);
    assert_eq!(redeemed.account.id, w.member.id);
    let devices = SqliteDeviceStore::new(w.invites.pool.clone());
    assert_eq!(
        devices
            .list_for_account(w.member.id, false)
            .await
            .unwrap()
            .len(),
        1
    );
    assert!(matches!(
        w.invites.redeem_code("link", None, None, 102).await,
        Err(InviteManagementError::Unavailable(
            InviteAvailability::Exhausted
        ))
    ));
    assert!(link.link_expires_at.is_some());
}

#[tokio::test]
async fn redeem_link_is_for_exactly_the_code_s_account() {
    let w = world().await;
    w.invites
        .create_self_link(w.member.id, "mine", 100)
        .await
        .unwrap();
    assert!(matches!(
        w.invites.redeem_link("mine", w.admin.id, None, 101).await,
        Err(InviteManagementError::LinkConflict(_))
    ));
    assert!(matches!(
        w.invites
            .redeem_link("mine", Uuid::new_v4(), None, 101)
            .await,
        Err(InviteManagementError::AccountNotFound)
    ));
    assert_eq!(
        w.invites.check_code("mine", 101).await.unwrap().use_count,
        0
    );
    w.invites
        .redeem_link("mine", w.member.id, None, 101)
        .await
        .unwrap();
    assert!(matches!(
        w.invites.check_code("nope", 101).await,
        Err(InviteManagementError::InviteNotFound)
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
