//! invite-code admin commands: haruspex's handlers over grimoire's stores.

use crate::admin_dispatch::helpers::internal;
use crate::database;
use crate::offal::Caller;
use crate::response::GrimoireResponse;
use crate::users::{accounts::account_store_for, default_role};
use crate::wordlist::generate_codes;
use haruspex::account::sqlite::SqliteAccountStore;
use haruspex::api::invites::InviteAdmin;
use haruspex::invite::code::CodeStyle;
use haruspex::invite::sqlite::SqliteInviteStore;
use serde_json::Value as JsonValue;

pub(in crate::admin_dispatch) fn new_codes(
    word_count: usize,
    count: u32,
) -> GrimoireResponse<Vec<String>> {
    generate_codes(CodeStyle::Words(word_count), count)
}

pub(in crate::admin_dispatch) async fn stores(
) -> Result<(SqliteInviteStore, SqliteAccountStore), GrimoireResponse<JsonValue>> {
    let pool = database::connect_haruspex()
        .await
        .map_err(|error| internal(format!("failed to open the invite store: {error}")))?;
    Ok((
        SqliteInviteStore::new(pool.clone()),
        account_store_for(pool),
    ))
}

/// run one admin invite command against freshly opened stores.
macro_rules! run {
    ($caller:expr, $method:ident $(, $args:expr)?) => {{
        let (invites, accounts) = match stores().await {
            Ok(stores) => stores,
            Err(failed) => return failed,
        };
        InviteAdmin {
            invites: &invites,
            accounts: &accounts,
            default_role: default_role(),
            new_codes: &new_codes,
        }
        .$method($caller $(, $args)?)
        .await
    }};
}

pub(in crate::admin_dispatch) async fn list(
    args: JsonValue,
    caller: &Caller,
) -> GrimoireResponse<JsonValue> {
    run!(caller, list, args)
}

pub(in crate::admin_dispatch) async fn generate(
    args: JsonValue,
    caller: &Caller,
) -> GrimoireResponse<JsonValue> {
    run!(caller, generate, args)
}

pub(in crate::admin_dispatch) async fn revoke(
    args: JsonValue,
    caller: &Caller,
) -> GrimoireResponse<JsonValue> {
    run!(caller, revoke, args)
}

pub(in crate::admin_dispatch) async fn revoke_all(caller: &Caller) -> GrimoireResponse<JsonValue> {
    run!(caller, revoke_all)
}

pub(in crate::admin_dispatch) async fn update_role(
    args: JsonValue,
    caller: &Caller,
) -> GrimoireResponse<JsonValue> {
    run!(caller, update_role, args)
}
