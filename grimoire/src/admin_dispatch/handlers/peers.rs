//! device (peer node) admin commands: haruspex's handlers over grimoire's store.

use crate::admin_dispatch::helpers::internal;
use crate::database;
use crate::response::GrimoireResponse;
use haruspex::api::peers::PeerAdmin;
use haruspex::device::sqlite::SqliteDeviceStore;
use serde_json::Value as JsonValue;

async fn devices() -> Result<SqliteDeviceStore, GrimoireResponse<JsonValue>> {
    database::connect_haruspex()
        .await
        .map(SqliteDeviceStore::new)
        .map_err(|error| internal(format!("failed to open the device store: {error}")))
}

/// run one admin device command against a freshly opened store.
macro_rules! run {
    ($method:ident, $args:expr) => {{
        let devices = match devices().await {
            Ok(devices) => devices,
            Err(failed) => return failed,
        };
        PeerAdmin { devices: &devices }.$method($args).await
    }};
}

pub(in crate::admin_dispatch) async fn list_for_user(
    args: JsonValue,
) -> GrimoireResponse<JsonValue> {
    run!(list_for_user, args)
}

pub(in crate::admin_dispatch) async fn list_all(args: JsonValue) -> GrimoireResponse<JsonValue> {
    run!(list_all, args)
}

pub(in crate::admin_dispatch) async fn remove(args: JsonValue) -> GrimoireResponse<JsonValue> {
    run!(remove, args)
}

pub(in crate::admin_dispatch) async fn restore(args: JsonValue) -> GrimoireResponse<JsonValue> {
    run!(restore, args)
}

pub(in crate::admin_dispatch) async fn hard_delete(args: JsonValue) -> GrimoireResponse<JsonValue> {
    run!(hard_delete, args)
}

pub(in crate::admin_dispatch) async fn hard_delete_for_user(
    args: JsonValue,
) -> GrimoireResponse<JsonValue> {
    run!(hard_delete_for_user, args)
}

pub(in crate::admin_dispatch) async fn reassign_user(
    args: JsonValue,
) -> GrimoireResponse<JsonValue> {
    run!(reassign_user, args)
}

pub(in crate::admin_dispatch) async fn add_for_user(
    args: JsonValue,
) -> GrimoireResponse<JsonValue> {
    run!(add_for_user, args)
}

pub(in crate::admin_dispatch) async fn allow(args: JsonValue) -> GrimoireResponse<JsonValue> {
    run!(allow, args)
}
