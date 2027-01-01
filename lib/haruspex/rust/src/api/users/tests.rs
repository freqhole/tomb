use super::*;
use crate::account::sqlite::SqliteAccountStore;
use crate::invite::sqlite::SqliteInviteStore;
use serde_json::json;
use std::sync::Mutex;

#[derive(Default)]
struct Erased(Mutex<Vec<Uuid>>);

#[async_trait]
impl AccountErasure for Erased {
    async fn erase(&self, account: Uuid) -> Result<(), ErrorDetail> {
        self.0.lock().unwrap().push(account);
        Ok(())
    }
}

fn one_code(_: usize, _: u32) -> ApiResponse<Vec<String>> {
    ApiResponse::success("codes", vec!["link-1234".to_string()])
}

struct World {
    accounts: SqliteAccountStore,
    invites: SqliteInviteStore,
    erased: Erased,
    root: Caller,
    admin: Caller,
    bob: Caller,
}

async fn world() -> World {
    let pool = crate::sqlite::test_pool().await;
    let accounts = SqliteAccountStore::new(pool.clone());
    let root = accounts.bootstrap_root("freqroot", 1).await.unwrap();
    let admin = accounts
        .create_account("alice", Role::Admin, 2)
        .await
        .unwrap();
    let bob = accounts
        .create_account("bob", Role::Member, 2)
        .await
        .unwrap();
    let caller =
        |account: Account| Caller::new(wire_id(account.id), account.username, account.role);
    World {
        invites: SqliteInviteStore::new(pool),
        accounts,
        erased: Erased::default(),
        root: caller(root),
        admin: caller(admin),
        bob: caller(bob),
    }
}

fn api(world: &World) -> UserAdmin<'_, SqliteAccountStore, SqliteInviteStore> {
    UserAdmin {
        accounts: &world.accounts,
        invites: &world.invites,
        erasure: &world.erased,
        new_codes: &one_code,
    }
}

#[tokio::test]
async fn listing_filters_and_assignable_hides_root() {
    let world = world().await;
    let api = api(&world);

    let all = api.list(&world.admin, Value::Null).await.data.unwrap();
    assert_eq!(all.as_array().unwrap().len(), 3);
    let members = api
        .list(&world.admin, json!({ "role": "member" }))
        .await
        .data
        .unwrap();
    assert_eq!(members.as_array().unwrap().len(), 1);
    let assignable = api
        .list_assignable(&world.admin, Value::Null)
        .await
        .data
        .unwrap();
    let names: Vec<_> = assignable
        .as_array()
        .unwrap()
        .iter()
        .map(|u| u["username"].clone())
        .collect();
    assert_eq!(names.len(), 2);
    assert!(!names.contains(&json!("freqroot")));
    assert!(!api.list(&world.bob, Value::Null).await.success);
    assert_eq!(
        api.list(&world.admin, json!({ "role": "owner" }))
            .await
            .errors[0]
            .error_type,
        "bad_request"
    );
}

#[tokio::test]
async fn roles_deletes_and_restores_follow_the_rules() {
    let world = world().await;
    let api = api(&world);

    let promote = api
        .update_role(
            &world.admin,
            json!({ "user_id": world.bob.user_id, "role": "admin" }),
        )
        .await;
    assert!(promote.success, "{promote:?}");
    let to_root = api
        .update_role(
            &world.admin,
            json!({ "user_id": world.bob.user_id, "role": "root" }),
        )
        .await;
    assert_eq!(to_root.errors[0].error_type, "root_not_grantable");

    let bob = json!({ "user_id": world.bob.user_id });
    assert!(api.delete(&world.admin, bob.clone()).await.success);
    let gone = api.get(bob.clone()).await.data.unwrap();
    assert!(gone["deleted_at"].is_number());
    let back = api.restore(&world.admin, bob).await.data.unwrap();
    assert_eq!(back["deleted_at"], Value::Null);
    assert_eq!(
        api.get(json!({ "user_id": "nope" })).await.errors[0].error_type,
        "account_not_found"
    );
}

#[tokio::test]
async fn hard_delete_checks_first_then_erases() {
    let world = world().await;
    let api = api(&world);

    for refused in [
        api.hard_delete(&world.admin, json!({ "user_id": world.root.user_id }))
            .await,
        api.hard_delete(&world.admin, json!({ "user_id": world.admin.user_id }))
            .await,
        api.hard_delete(&world.bob, json!({ "user_id": world.admin.user_id }))
            .await,
    ] {
        assert!(!refused.success);
    }
    assert!(world.erased.0.lock().unwrap().is_empty());

    let done = api
        .hard_delete(&world.admin, json!({ "user_id": world.bob.user_id }))
        .await;
    assert!(done.success, "{done:?}");
    assert_eq!(world.erased.0.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn an_account_link_code_is_made_for_an_existing_account() {
    let world = world().await;
    let api = api(&world);

    let link = api
        .generate_account_link(&world.admin, json!({ "user_id": world.bob.user_id }))
        .await;
    assert_eq!(link.data.unwrap()["code"], "link-1234");
    let for_root = api
        .generate_account_link(&world.admin, json!({ "user_id": world.root.user_id }))
        .await;
    assert!(!for_root.success);
}
