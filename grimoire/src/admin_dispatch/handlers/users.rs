//! account admin commands: haruspex's handlers over grimoire's stores, plus
//! the api key commands (they answer with a `User`, which stays here).

use crate::admin_dispatch::handlers::invites::{new_codes, stores};
use crate::admin_dispatch::helpers::{decode, to_value};
use crate::error::ErrorDetail;
use crate::offal::Caller;
use crate::response::GrimoireResponse;
use crate::users::{accounts::user_id_for_identity, UserService};
use async_trait::async_trait;
use haruspex::api::users::{AccountErasure, AdminUserSummary, UserAdmin};
use serde::Deserialize;
use serde_json::Value as JsonValue;
use uuid::Uuid;

/// grimoire's rows about an account, then the account.
struct Erasure;

#[async_trait]
impl AccountErasure for Erasure {
    async fn erase(&self, account: Uuid) -> Result<(), ErrorDetail> {
        UserService::new()
            .erase_user(&user_id_for_identity(account))
            .await
            .map_err(ErrorDetail::from)
    }
}

/// run one admin account command against freshly opened stores.
macro_rules! run {
    ($method:ident $(, $args:expr)*) => {{
        let (invites, accounts) = match stores().await {
            Ok(stores) => stores,
            Err(failed) => return failed,
        };
        UserAdmin {
            accounts: &accounts,
            invites: &invites,
            erasure: &Erasure,
            new_codes: &new_codes,
        }
        .$method($($args),*)
        .await
    }};
}

pub(in crate::admin_dispatch) async fn list(
    args: JsonValue,
    caller: &Caller,
) -> GrimoireResponse<JsonValue> {
    run!(list, caller, args)
}

pub(in crate::admin_dispatch) async fn list_assignable(
    args: JsonValue,
    caller: &Caller,
) -> GrimoireResponse<JsonValue> {
    run!(list_assignable, caller, args)
}

pub(in crate::admin_dispatch) async fn get(args: JsonValue) -> GrimoireResponse<JsonValue> {
    run!(get, args)
}

pub(in crate::admin_dispatch) async fn update_role(
    args: JsonValue,
    caller: &Caller,
) -> GrimoireResponse<JsonValue> {
    run!(update_role, caller, args)
}

pub(in crate::admin_dispatch) async fn delete(
    args: JsonValue,
    caller: &Caller,
) -> GrimoireResponse<JsonValue> {
    run!(delete, caller, args)
}

pub(in crate::admin_dispatch) async fn hard_delete(
    args: JsonValue,
    caller: &Caller,
) -> GrimoireResponse<JsonValue> {
    run!(hard_delete, caller, args)
}

pub(in crate::admin_dispatch) async fn restore(
    args: JsonValue,
    caller: &Caller,
) -> GrimoireResponse<JsonValue> {
    run!(restore, caller, args)
}

pub(in crate::admin_dispatch) async fn generate_account_link(
    args: JsonValue,
    caller: &Caller,
) -> GrimoireResponse<JsonValue> {
    run!(generate_account_link, caller, args)
}

#[derive(Deserialize)]
struct UserIdRequest {
    user_id: String,
}

/// generate (or regenerate) the api key for a user.
/// args: `{ user_id: String }`
pub(in crate::admin_dispatch) async fn generate_api_key(
    args: JsonValue,
) -> GrimoireResponse<JsonValue> {
    let request: UserIdRequest = match decode(args) {
        Ok(request) => request,
        Err(refused) => return refused,
    };
    let response = UserService::new().generate_api_key(&request.user_id).await;
    to_value(response.map(AdminUserSummary::from))
}

/// revoke the api key for a user.
/// args: `{ user_id: String }`
pub(in crate::admin_dispatch) async fn revoke_api_key(
    args: JsonValue,
) -> GrimoireResponse<JsonValue> {
    let request: UserIdRequest = match decode(args) {
        Ok(request) => request,
        Err(refused) => return refused,
    };
    let response = UserService::new().revoke_api_key(&request.user_id).await;
    to_value(response.map(AdminUserSummary::from))
}
