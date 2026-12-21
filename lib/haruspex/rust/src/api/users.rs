//! admin account commands: list, get, role changes, soft and hard delete,
//! restore and account-link codes.
//!
//! wire types and handlers over [`ManagedAccountStore`]. an app supplies the
//! stores, its default role, how it makes invite codes, and how it erases the
//! rest of what it knows about an account.

use super::support::caller::{wire_id, Caller};
use super::support::helpers::{
    bad_request, decode, decode_or_default, forbidden, parse_role, to_value, JsonResponse,
};
use super::support::response::{ApiResponse, ErrorDetail, Respond};
use crate::account::{Account, AccountManagementError, AccountQuery, ManagedAccountStore};
use crate::acl::Role;
use crate::invite::store::{InviteCodeType, ManagedInviteStore, NewInvite};
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use time::OffsetDateTime;
use uuid::Uuid;
use zod_gen_derive::ZodSchema;

/// the reserved name of the instance root account, hidden from assignment pickers.
const ROOT_USERNAME: &str = "freqroot";
/// a link code lets its account add a device for a day.
const ADMIN_LINK_HOURS: i64 = 24;
const LINK_CODE_WORDS: usize = 4;

/// minimal account shape surfaced to admin clients.
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AdminUserSummary {
    pub id: String,
    pub username: String,
    /// lowercase role: "root" | "admin" | "member" | "viewer"
    pub role: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
    pub haruspex_user_id: Option<String>,
}

impl From<Account> for AdminUserSummary {
    /// accounts do not track an update time: the closest value is when the
    /// account was last deleted, else created.
    fn from(account: Account) -> Self {
        let haruspex_user_id = account
            .metadata
            .as_ref()
            .and_then(|metadata| metadata.get("haruspex_user_id"))
            .and_then(Value::as_str)
            .map(str::to_string);
        Self {
            id: wire_id(account.id),
            username: account.username,
            role: account.role.to_string(),
            created_at: account.created_at,
            updated_at: account.deleted_at.unwrap_or(account.created_at),
            deleted_at: account.deleted_at,
            haruspex_user_id,
        }
    }
}

/// request for `users_list`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, ZodSchema)]
pub struct AdminUsersListRequest {
    pub include_deleted: Option<bool>,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
    /// filter by exact username
    pub username: Option<String>,
    /// filter by role string ("root"|"admin"|"member"|"viewer")
    pub role: Option<String>,
}

/// request for `users_get`.
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AdminUsersGetRequest {
    pub user_id: String,
}

/// request for `users_update_role`.
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AdminUsersUpdateRoleRequest {
    pub user_id: String,
    /// new role ("admin"|"member"|"viewer"; "root" is rejected)
    pub role: String,
}

/// request for `users_delete`.
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AdminUsersDeleteRequest {
    pub user_id: String,
}

/// request for `users_hard_delete`: permanent "delete forever".
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AdminUsersHardDeleteRequest {
    pub user_id: String,
}

/// request for `users_restore`: clears `deleted_at` on a soft-deleted account
/// and brings back its devices.
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AdminUsersRestoreRequest {
    pub user_id: String,
}

/// request for `users_generate_account_link`.
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AdminUsersGenerateAccountLinkRequest {
    pub user_id: String,
}

/// response for `users_generate_account_link`.
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AdminAccountLinkResponse {
    pub code: String,
}

/// everything an app keeps about an account besides haruspex's own rows.
#[async_trait]
pub trait AccountErasure: Send + Sync {
    /// remove the app's rows about `account`, then the account itself. called
    /// only after haruspex's hard-delete checks passed.
    async fn erase(&self, account: Uuid) -> Result<(), ErrorDetail>;
}

/// the app's side of account administration.
pub struct UserAdmin<'a, A, I> {
    pub accounts: &'a A,
    pub invites: &'a I,
    pub erasure: &'a dyn AccountErasure,
    /// `(word_count, count)` to that many codes
    pub new_codes: &'a (dyn Fn(usize, u32) -> ApiResponse<Vec<String>> + Sync),
}

fn now() -> i64 {
    OffsetDateTime::now_utc().unix_timestamp()
}

/// a client's user id names an account only when it is an id.
fn account_id(user_id: &str) -> Result<Uuid, AccountManagementError> {
    Uuid::parse_str(user_id).map_err(|_| AccountManagementError::NotFound)
}

fn query(request: AdminUsersListRequest, default_limit: u32) -> Result<AccountQuery, JsonResponse> {
    let role = request.role.as_deref().map(parse_role).transpose()?;
    Ok(AccountQuery {
        username_contains: request.username,
        role,
        include_deleted: request.include_deleted.unwrap_or(false),
        limit: Some(request.limit.unwrap_or(default_limit)),
        offset: Some(request.offset.unwrap_or(0)),
    })
}

impl<A: ManagedAccountStore, I: ManagedInviteStore> UserAdmin<'_, A, I> {
    fn actor(caller: &Caller) -> Result<Uuid, JsonResponse> {
        caller
            .account_id()
            .ok_or_else(|| forbidden("admin role required"))
    }

    async fn summaries(
        &self,
        caller: &Caller,
        args: Value,
        default_limit: u32,
        keep: impl Fn(&Account) -> bool,
    ) -> JsonResponse {
        let request: AdminUsersListRequest = match decode_or_default(args) {
            Ok(request) => request,
            Err(refused) => return refused,
        };
        let (actor, query) = match (Self::actor(caller), query(request, default_limit)) {
            (Ok(actor), Ok(query)) => (actor, query),
            (Err(refused), _) | (_, Err(refused)) => return refused,
        };
        to_value(
            self.accounts
                .list_as(actor, &query)
                .await
                .map(|accounts| {
                    accounts
                        .into_iter()
                        .filter(|account| keep(account))
                        .map(AdminUserSummary::from)
                        .collect::<Vec<_>>()
                })
                .respond_with(|users| format!("Found {} user(s)", users.len())),
        )
    }

    pub async fn list(&self, caller: &Caller, args: Value) -> JsonResponse {
        self.summaries(caller, args, 50, |_| true).await
    }

    /// accounts that make sense in a device-assignment picker: never root.
    pub async fn list_assignable(&self, caller: &Caller, args: Value) -> JsonResponse {
        self.summaries(caller, args, 100, |account| {
            account.role != Role::Root && !account.username.eq_ignore_ascii_case(ROOT_USERNAME)
        })
        .await
    }

    pub async fn get(&self, args: Value) -> JsonResponse {
        let request: AdminUsersGetRequest = match decode(args) {
            Ok(request) => request,
            Err(refused) => return refused,
        };
        let found = match account_id(&request.user_id) {
            Ok(id) => self
                .accounts
                .get(id)
                .await
                .map_err(AccountManagementError::from)
                .and_then(|account| account.ok_or(AccountManagementError::NotFound)),
            Err(error) => Err(error),
        };
        to_value(found.map(AdminUserSummary::from).respond("User found"))
    }

    pub async fn update_role(&self, caller: &Caller, args: Value) -> JsonResponse {
        let request: AdminUsersUpdateRoleRequest = match decode(args) {
            Ok(request) => request,
            Err(refused) => return refused,
        };
        let role = match parse_role(&request.role) {
            Ok(role) => role,
            Err(refused) => return refused,
        };
        let actor = match Self::actor(caller) {
            Ok(actor) => actor,
            Err(refused) => return refused,
        };
        let changed = match account_id(&request.user_id) {
            Ok(target) => self.accounts.set_role_as(actor, target, role).await,
            Err(error) => Err(error),
        };
        to_value(changed.map(|_| ()).respond("User updated successfully"))
    }

    pub async fn delete(&self, caller: &Caller, args: Value) -> JsonResponse {
        let request: AdminUsersDeleteRequest = match decode(args) {
            Ok(request) => request,
            Err(refused) => return refused,
        };
        let actor = match Self::actor(caller) {
            Ok(actor) => actor,
            Err(refused) => return refused,
        };
        let deleted = match account_id(&request.user_id) {
            Ok(target) => self.accounts.delete_as(actor, target, now()).await,
            Err(error) => Err(error),
        };
        to_value(deleted.map(|_| ()).respond("User deleted successfully"))
    }

    pub async fn restore(&self, caller: &Caller, args: Value) -> JsonResponse {
        let request: AdminUsersRestoreRequest = match decode(args) {
            Ok(request) => request,
            Err(refused) => return refused,
        };
        let actor = match Self::actor(caller) {
            Ok(actor) => actor,
            Err(refused) => return refused,
        };
        let restored = match account_id(&request.user_id) {
            Ok(target) => self.accounts.restore_as(actor, target).await,
            Err(error) => Err(error),
        };
        to_value(
            restored
                .map(AdminUserSummary::from)
                .respond("User restored"),
        )
    }

    /// permanently delete an account: haruspex's checks first, then the app
    /// erases what it knows (and the account itself).
    pub async fn hard_delete(&self, caller: &Caller, args: Value) -> JsonResponse {
        let request: AdminUsersHardDeleteRequest = match decode(args) {
            Ok(request) => request,
            Err(refused) => return refused,
        };
        let actor = match Self::actor(caller) {
            Ok(actor) => actor,
            Err(refused) => return refused,
        };
        let target = match account_id(&request.user_id) {
            Ok(target) => target,
            Err(error) => return to_value(Err::<(), _>(error).respond("")),
        };
        if let Err(error) = self.accounts.check_hard_delete_as(actor, target).await {
            return to_value(Err::<(), _>(error).respond(""));
        }
        match self.erasure.erase(target).await {
            Ok(()) => to_value(ApiResponse::success("user permanently deleted", ())),
            Err(error) => to_value(ApiResponse::<()>::failure(
                "failed to hard-delete user",
                vec![error],
            )),
        }
    }

    /// a 24-hour account-link code for an existing account, so its owner can
    /// add a passkey on a new device.
    pub async fn generate_account_link(&self, caller: &Caller, args: Value) -> JsonResponse {
        let request: AdminUsersGenerateAccountLinkRequest = match decode(args) {
            Ok(request) => request,
            Err(refused) => return refused,
        };
        let actor = match Self::actor(caller) {
            Ok(actor) => actor,
            Err(refused) => return refused,
        };
        let target = match account_id(&request.user_id) {
            Ok(target) => target,
            Err(_) => return bad_request("user_id is not an account id"),
        };
        let codes = match (self.new_codes)(LINK_CODE_WORDS, 1) {
            ApiResponse {
                data: Some(codes), ..
            } => codes,
            failed => {
                return to_value(ApiResponse::<()>::failure(
                    "Failed to generate invite code",
                    failed.errors,
                ))
            }
        };
        let link = NewInvite {
            code_type: InviteCodeType::AccountLink,
            grants_role: Role::least_privileged(),
            link_for_user_id: Some(target),
            expires_hours: Some(ADMIN_LINK_HOURS),
            max_uses: 1,
        };
        to_value(
            self.invites
                .create_as(actor, &link, &codes, now())
                .await
                .map(|created| AdminAccountLinkResponse {
                    code: created
                        .into_iter()
                        .next()
                        .map(|c| c.code)
                        .unwrap_or_default(),
                })
                .respond("Generated 1 invite code(s)"),
        )
    }
}

#[cfg(test)]
mod tests {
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
}
