//! admin invite-code commands: list, generate, revoke, revoke all, change role.
//!
//! wire types and handlers over [`ManagedInviteStore`]. an app supplies the
//! stores, its default role, and how it turns a word count into codes
//! (haruspex has no wordlist of its own).

use super::caller::{wire_id, Caller};
use super::helpers::{bad_request, decode, decode_or_default, forbidden, to_value, JsonResponse};
use super::response::{ApiResponse, Respond};
use crate::account::{AccountQuery, ManagedAccountStore};
use crate::acl::Role;
use crate::invite::store::{InviteCodeType, ManagedInviteStore, NewInvite};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use time::OffsetDateTime;
use uuid::Uuid;
use zod_gen_derive::ZodSchema;

/// invite code summary tailored for the admin UI.
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AdminInviteInfo {
    pub code: String,
    /// "invite" | "account-link"
    pub code_type: String,
    /// role string ("admin"|"member"|"viewer")
    pub grants_role: String,
    pub created_at: i64,
    pub expires_at: Option<i64>,
    pub used_at: Option<i64>,
    pub used_by: Option<String>,
    pub used_by_username: Option<String>,
    pub link_for_user_id: Option<String>,
    pub link_for_username: Option<String>,
    pub is_active: bool,
}

/// request for `invites_list`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, ZodSchema)]
pub struct AdminInvitesListRequest {
    pub active_only: Option<bool>,
}

/// request for `invites_generate`.
///
/// `count` and `word_count` control code generation; `role` and
/// `expires_hours` shape the invites.
#[derive(Debug, Clone, Default, Serialize, Deserialize, ZodSchema)]
pub struct AdminInvitesGenerateRequest {
    pub count: Option<u32>,
    pub word_count: Option<u32>,
    /// "admin" | "member" | "viewer" (root is rejected)
    pub role: Option<String>,
    pub expires_hours: Option<u32>,
}

/// single generated invite returned from `invites_generate`.
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AdminGeneratedInvite {
    pub code: String,
    pub grants_role: String,
    pub expires_at: Option<i64>,
}

/// response for `invites_generate`.
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AdminInvitesGenerateResponse {
    pub codes: Vec<AdminGeneratedInvite>,
}

/// request for `invites_revoke`.
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AdminInvitesRevokeRequest {
    pub code: String,
}

/// response for `invites_revoke_all`.
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AdminInvitesRevokeAllResponse {
    pub revoked: u64,
}

/// request for `invites_update_role`.
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AdminInvitesUpdateRoleRequest {
    pub code: String,
    /// new role ("admin"|"member"|"viewer")
    pub role: String,
}

/// words in a generated code when the request does not say.
const DEFAULT_WORD_COUNT: u32 = 3;

/// the app's side of invite administration.
pub struct InviteAdmin<'a, I, A> {
    pub invites: &'a I,
    pub accounts: &'a A,
    /// the role an invite grants when the request names none
    pub default_role: Role,
    /// `(word_count, count)` to that many codes
    pub new_codes: &'a (dyn Fn(usize, u32) -> ApiResponse<Vec<String>> + Sync),
}

fn now() -> i64 {
    OffsetDateTime::now_utc().unix_timestamp()
}

fn parse_role(role: &str) -> Result<Role, JsonResponse> {
    role.parse::<Role>().map_err(|_| {
        bad_request(format!(
            "invalid role '{role}': expected root, admin, member, or viewer"
        ))
    })
}

impl<I: ManagedInviteStore, A: ManagedAccountStore> InviteAdmin<'_, I, A> {
    fn actor(caller: &Caller) -> Result<Uuid, JsonResponse> {
        caller
            .account_id()
            .ok_or_else(|| forbidden("admin role required"))
    }

    pub async fn list(&self, caller: &Caller, args: Value) -> JsonResponse {
        let request: AdminInvitesListRequest = match decode_or_default(args) {
            Ok(request) => request,
            Err(refused) => return refused,
        };
        let actor = match Self::actor(caller) {
            Ok(actor) => actor,
            Err(refused) => return refused,
        };
        let listed = self
            .invites
            .list_as(actor, request.active_only.unwrap_or(false))
            .await
            .respond_with(|codes| format!("Found {} invite code(s)", codes.len()));
        let ApiResponse {
            success,
            message,
            data,
            errors,
        } = listed;
        let Some(codes) = data else {
            return ApiResponse {
                success,
                message,
                data: None,
                errors,
            };
        };

        let needs_names = codes
            .iter()
            .any(|code| code.used_by.is_some() || code.link_for_user_id.is_some());
        let names: HashMap<Uuid, String> = if needs_names {
            let everyone = AccountQuery {
                include_deleted: true,
                ..Default::default()
            };
            self.accounts
                .list_as(actor, &everyone)
                .await
                .unwrap_or_default()
                .into_iter()
                .map(|account| (account.id, account.username))
                .collect()
        } else {
            HashMap::new()
        };

        let infos: Vec<AdminInviteInfo> = codes
            .into_iter()
            .map(|code| AdminInviteInfo {
                code_type: code.code_type.as_str().to_string(),
                grants_role: code.grants_role.to_string(),
                created_at: code.created_at,
                expires_at: code.link_expires_at,
                used_at: code.used_at,
                used_by_username: code.used_by.and_then(|id| names.get(&id).cloned()),
                used_by: code.used_by.map(wire_id),
                link_for_username: code.link_for_user_id.and_then(|id| names.get(&id).cloned()),
                link_for_user_id: code.link_for_user_id.map(wire_id),
                is_active: code.is_active,
                code: code.code,
            })
            .collect();
        to_value(ApiResponse::success(message, infos))
    }

    pub async fn generate(&self, caller: &Caller, args: Value) -> JsonResponse {
        let request: AdminInvitesGenerateRequest = match decode_or_default(args) {
            Ok(request) => request,
            Err(refused) => return refused,
        };
        let grants_role = match request.role.as_deref() {
            None => self.default_role,
            Some(role) => match parse_role(role) {
                Ok(role) => role,
                Err(refused) => return refused,
            },
        };
        let actor = match Self::actor(caller) {
            Ok(actor) => actor,
            Err(refused) => return refused,
        };
        let word_count = request.word_count.unwrap_or(DEFAULT_WORD_COUNT) as usize;
        let codes = match (self.new_codes)(word_count, request.count.unwrap_or(1)) {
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
        let invite = NewInvite {
            code_type: InviteCodeType::Invite,
            grants_role,
            link_for_user_id: None,
            expires_hours: request.expires_hours.map(i64::from),
            max_uses: 1,
        };
        to_value(
            self.invites
                .create_as(actor, &invite, &codes, now())
                .await
                .map(|created| AdminInvitesGenerateResponse {
                    codes: created
                        .into_iter()
                        .map(|code| AdminGeneratedInvite {
                            code: code.code,
                            grants_role: code.grants_role.to_string(),
                            expires_at: code.link_expires_at,
                        })
                        .collect(),
                })
                .respond_with(|generated| {
                    format!("Generated {} invite code(s)", generated.codes.len())
                }),
        )
    }

    pub async fn revoke(&self, caller: &Caller, args: Value) -> JsonResponse {
        let request: AdminInvitesRevokeRequest = match decode(args) {
            Ok(request) => request,
            Err(refused) => return refused,
        };
        let actor = match Self::actor(caller) {
            Ok(actor) => actor,
            Err(refused) => return refused,
        };
        to_value(
            self.invites
                .deactivate_as(actor, &request.code)
                .await
                .respond("Invite code deactivated successfully"),
        )
    }

    pub async fn revoke_all(&self, caller: &Caller) -> JsonResponse {
        let actor = match Self::actor(caller) {
            Ok(actor) => actor,
            Err(refused) => return refused,
        };
        to_value(
            self.invites
                .deactivate_all_unused_as(actor)
                .await
                .map(|revoked| AdminInvitesRevokeAllResponse { revoked })
                .respond_with(|all| format!("{} invite code(s) deactivated", all.revoked)),
        )
    }

    pub async fn update_role(&self, caller: &Caller, args: Value) -> JsonResponse {
        let request: AdminInvitesUpdateRoleRequest = match decode(args) {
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
        to_value(
            self.invites
                .update_role_as(actor, &request.code, role)
                .await
                .map(|_| ())
                .respond("Invite code role updated successfully"),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::sqlite::SqliteAccountStore;
    use crate::invite::sqlite::SqliteInviteStore;
    use serde_json::json;

    struct World {
        invites: SqliteInviteStore,
        accounts: SqliteAccountStore,
        admin: Caller,
        member: Caller,
    }

    async fn world() -> World {
        let pool = crate::sqlite::test_pool().await;
        let accounts = SqliteAccountStore::new(pool.clone());
        accounts.bootstrap_root("freqroot", 1).await.unwrap();
        let admin = accounts.create_account("alice", Role::Admin, 2).await;
        let member = accounts.create_account("bob", Role::Member, 2).await;
        let caller = |account: crate::account::Account| {
            Caller::new(wire_id(account.id), account.username, account.role)
        };
        World {
            invites: SqliteInviteStore::new(pool),
            accounts,
            admin: caller(admin.unwrap()),
            member: caller(member.unwrap()),
        }
    }

    fn two_words(words: usize, count: u32) -> ApiResponse<Vec<String>> {
        ApiResponse::success(
            "codes",
            (0..count).map(|n| format!("{words}-word-{n}")).collect(),
        )
    }

    fn admin_api(world: &World) -> InviteAdmin<'_, SqliteInviteStore, SqliteAccountStore> {
        InviteAdmin {
            invites: &world.invites,
            accounts: &world.accounts,
            default_role: Role::Viewer,
            new_codes: &two_words,
        }
    }

    #[tokio::test]
    async fn generate_list_update_and_revoke_round_trip() {
        let world = world().await;
        let api = admin_api(&world);

        let generated = api
            .generate(&world.admin, json!({ "count": 2, "role": "member" }))
            .await;
        assert!(generated.success, "{generated:?}");
        let codes = generated.data.unwrap()["codes"].as_array().unwrap().clone();
        assert_eq!(codes.len(), 2);
        assert_eq!(codes[0]["grants_role"], "member");
        let code = codes[0]["code"].as_str().unwrap().to_string();

        let changed = api
            .update_role(&world.admin, json!({ "code": code, "role": "viewer" }))
            .await;
        assert!(changed.success, "{changed:?}");

        let listed = api.list(&world.admin, Value::Null).await;
        let listed = listed.data.unwrap();
        let first = listed
            .as_array()
            .unwrap()
            .iter()
            .find(|info| info["code"] == code.as_str())
            .unwrap();
        assert_eq!(first["grants_role"], "viewer");
        assert_eq!(first["code_type"], "invite");

        assert!(
            api.revoke(&world.admin, json!({ "code": code }))
                .await
                .success
        );
        let active = api
            .list(&world.admin, json!({ "active_only": true }))
            .await
            .data
            .unwrap();
        assert_eq!(active.as_array().unwrap().len(), 1);

        let revoked = api.revoke_all(&world.admin).await.data.unwrap();
        assert_eq!(revoked["revoked"], 1);
    }

    #[tokio::test]
    async fn a_missing_role_gets_the_default_and_root_is_refused() {
        let world = world().await;
        let api = admin_api(&world);

        let defaulted = api.generate(&world.admin, Value::Null).await;
        assert_eq!(defaulted.data.unwrap()["codes"][0]["grants_role"], "viewer");

        let root = api.generate(&world.admin, json!({ "role": "root" })).await;
        assert!(!root.success);
        assert_eq!(root.errors[0].error_type, "root_not_grantable");

        let unknown = api.generate(&world.admin, json!({ "role": "owner" })).await;
        assert_eq!(unknown.errors[0].error_type, "bad_request");
    }

    #[tokio::test]
    async fn only_admins_can_administer_invites() {
        let world = world().await;
        let api = admin_api(&world);

        for refused in [
            api.list(&world.member, Value::Null).await,
            api.generate(&world.member, Value::Null).await,
            api.revoke(&world.member, json!({ "code": "x" })).await,
            api.revoke_all(&world.member).await,
            api.update_role(&world.member, json!({ "code": "x", "role": "viewer" }))
                .await,
        ] {
            assert!(!refused.success);
            assert_eq!(refused.errors[0].error_type, "forbidden");
        }

        let stranger = Caller::new("not-an-account", "x", Role::Admin);
        assert!(!api.list(&stranger, Value::Null).await.success);
        assert_eq!(
            api.revoke(&world.admin, json!({ "wrong": 1 })).await.errors[0].error_type,
            "bad_request"
        );
    }
}
