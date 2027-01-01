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
    let catalog = include_str!("../../../i18n/en-US/haruspex.ftl");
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
