use super::*;
use crate::account::Account;

async fn setup() -> (SqliteAccountStore, [Account; 4]) {
    let store = SqliteAccountStore::new(crate::sqlite::test_pool().await);
    let root = store.bootstrap_root("freqroot", 1).await.unwrap();
    let mut accounts = vec![root];
    for (name, role, at) in [
        ("alice", Role::Admin, 2),
        ("bob", Role::Member, 3),
        ("carol", Role::Viewer, 4),
    ] {
        accounts.push(
            store
                .create(
                    Account {
                        id: Uuid::new_v4(),
                        username: name.into(),
                        role,
                        created_at: at,
                        deleted_at: None,
                        metadata: None,
                    },
                    ROOT_GRANTOR,
                )
                .await
                .unwrap(),
        );
    }
    let [root, admin, member, viewer]: [Account; 4] = accounts.try_into().unwrap();
    (store, [root, admin, member, viewer])
}

#[tokio::test]
async fn trusted_account_creation_checks_the_username_and_never_makes_root() {
    let (store, [_, _, member, _]) = setup().await;
    let created = store
        .create_account("dave", Role::Viewer, 10)
        .await
        .unwrap();
    assert_eq!(
        (created.username.as_str(), created.role),
        ("dave", Role::Viewer)
    );
    assert!(matches!(
        store.create_account("dave", Role::Member, 11).await,
        Err(AccountManagementError::UsernameTaken)
    ));
    assert!(matches!(
        store
            .create_account(&member.username, Role::Member, 11)
            .await,
        Err(AccountManagementError::UsernameTaken)
    ));
    assert!(matches!(
        store.create_account("x", Role::Member, 11).await,
        Err(AccountManagementError::InvalidUsername(_))
    ));
    assert!(matches!(
        store.create_account("rooty", Role::Root, 11).await,
        Err(AccountManagementError::RootNotGrantable)
    ));
    assert!(store.find_by_username("rooty").await.unwrap().is_none());
}

#[tokio::test]
async fn bootstrap_root_is_idempotent_and_refuses_a_second_root() {
    let store = SqliteAccountStore::new(crate::sqlite::test_pool().await);
    let root = store.bootstrap_root("freqroot", 1).await.unwrap();
    assert_eq!(root.role, Role::Root);
    assert_eq!(
        store.bootstrap_root("freqroot", 2).await.unwrap().id,
        root.id
    );
    assert!(matches!(
        store.bootstrap_root("someone-else", 3).await,
        Err(AccountManagementError::RootExists)
    ));
}

#[tokio::test]
async fn bootstrap_root_checks_the_username() {
    let store = SqliteAccountStore::new(crate::sqlite::test_pool().await);
    assert!(matches!(
        store.bootstrap_root("-bad", 1).await,
        Err(AccountManagementError::InvalidUsername(_))
    ));
    assert!(store.first_root().await.unwrap().is_none());
}

#[tokio::test]
async fn only_admins_list_and_restore_and_change_roles() {
    let (store, [root, admin, member, viewer]) = setup().await;
    assert_eq!(
        store
            .list_as(admin.id, &AccountQuery::default())
            .await
            .unwrap()
            .len(),
        4
    );
    for actor in [member.id, viewer.id] {
        assert!(matches!(
            store.list_as(actor, &AccountQuery::default()).await,
            Err(AccountManagementError::NotAuthorized)
        ));
        assert!(matches!(
            store.set_role_as(actor, viewer.id, Role::Member).await,
            Err(AccountManagementError::NotAuthorized)
        ));
        assert!(matches!(
            store.restore_as(actor, viewer.id).await,
            Err(AccountManagementError::NotAuthorized)
        ));
    }
    let promoted = store
        .set_role_as(admin.id, member.id, Role::Admin)
        .await
        .unwrap();
    assert_eq!(promoted.role, Role::Admin);
    assert!(matches!(
        store
            .set_role_as(admin.id, Uuid::new_v4(), Role::Member)
            .await,
        Err(AccountManagementError::NotFound)
    ));
    // the root role is never granted and a root account is never changed.
    assert!(matches!(
        store.set_role_as(admin.id, viewer.id, Role::Root).await,
        Err(AccountManagementError::RootNotGrantable)
    ));
    assert!(matches!(
        store.set_role_as(admin.id, root.id, Role::Member).await,
        Err(AccountManagementError::RootProtected)
    ));
}

#[tokio::test]
async fn a_deleted_actor_is_not_authorized() {
    let (store, [_, admin, member, _]) = setup().await;
    assert!(matches!(
        store.delete_as(admin.id, admin.id, 10).await,
        Err(AccountManagementError::LastAdmin)
    ));
    store.set_deleted_at(admin.id, Some(10)).await.unwrap();
    assert!(matches!(
        store.set_role_as(admin.id, member.id, Role::Viewer).await,
        Err(AccountManagementError::NotAuthorized)
    ));
}

#[tokio::test]
async fn accounts_delete_themselves_and_admins_delete_and_restore_others() {
    let (store, [_, admin, member, viewer]) = setup().await;
    assert!(matches!(
        store.delete_as(member.id, viewer.id, 10).await,
        Err(AccountManagementError::NotAuthorized)
    ));
    let own = store.delete_as(member.id, member.id, 10).await.unwrap();
    assert_eq!(own.deleted_at, Some(10));
    let other = store.delete_as(admin.id, viewer.id, 11).await.unwrap();
    assert_eq!(other.deleted_at, Some(11));
    // deleting again keeps the first timestamp.
    assert_eq!(
        store
            .delete_as(admin.id, viewer.id, 50)
            .await
            .unwrap()
            .deleted_at,
        Some(11)
    );
    assert_eq!(
        store
            .restore_as(admin.id, viewer.id)
            .await
            .unwrap()
            .deleted_at,
        None
    );
    assert!(matches!(
        store.restore_as(admin.id, Uuid::new_v4()).await,
        Err(AccountManagementError::NotFound)
    ));
}

#[tokio::test]
async fn hard_delete_checks_admin_not_self_not_root_and_existing() {
    let (store, [root, admin, member, _]) = setup().await;
    assert!(matches!(
        store.check_hard_delete_as(member.id, admin.id).await,
        Err(AccountManagementError::NotAuthorized)
    ));
    assert!(matches!(
        store.check_hard_delete_as(admin.id, admin.id).await,
        Err(AccountManagementError::CannotTargetSelf)
    ));
    assert!(matches!(
        store.check_hard_delete_as(admin.id, root.id).await,
        Err(AccountManagementError::RootProtected)
    ));
    assert!(matches!(
        store.check_hard_delete_as(admin.id, Uuid::new_v4()).await,
        Err(AccountManagementError::NotFound)
    ));
    assert_eq!(
        store
            .check_hard_delete_as(admin.id, member.id)
            .await
            .unwrap()
            .id,
        member.id
    );
}

#[tokio::test]
async fn rename_self_validates_and_refuses_a_taken_name() {
    let (store, [_, admin, member, _]) = setup().await;
    assert!(matches!(
        store.rename_self(member.id, "a").await,
        Err(AccountManagementError::InvalidUsername(_))
    ));
    assert!(matches!(
        store.rename_self(member.id, "alice").await,
        Err(AccountManagementError::UsernameTaken)
    ));
    // keeping your own name is fine.
    assert_eq!(
        store.rename_self(admin.id, "alice").await.unwrap().username,
        "alice"
    );
    assert_eq!(
        store
            .rename_self(member.id, "robert")
            .await
            .unwrap()
            .username,
        "robert"
    );
    assert!(matches!(
        store.rename_self(Uuid::new_v4(), "ghost").await,
        Err(AccountManagementError::NotAuthorized)
    ));
}
