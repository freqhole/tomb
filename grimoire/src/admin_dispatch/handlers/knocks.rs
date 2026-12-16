//! knock admin commands (accept, reject, delete, reject all); listing is
//! inline in the dispatch table.

use crate::admin_dispatch::helpers::{decode, to_value};
use crate::federation::knock;
use crate::offal::Caller;
use crate::response::GrimoireResponse;
use haruspex::api::knocks::{
    KnocksAcceptRequest, KnocksDeleteRequest, KnocksRejectRequest, ProcessKnockRequest,
};
use serde_json::Value as JsonValue;

pub(in crate::admin_dispatch) async fn accept(
    args: JsonValue,
    caller: &Caller,
) -> GrimoireResponse<JsonValue> {
    let request: KnocksAcceptRequest = match decode(args) {
        Ok(request) => request,
        Err(refused) => return refused,
    };
    let process = ProcessKnockRequest {
        username: request.username,
        role: request.role,
        user_id: request.user_id,
    };
    to_value(knock::accept_knock(&request.knock_id, process, &caller.user_id).await)
}

pub(in crate::admin_dispatch) async fn reject(
    args: JsonValue,
    caller: &Caller,
) -> GrimoireResponse<JsonValue> {
    match decode::<KnocksRejectRequest>(args) {
        Ok(request) => to_value(knock::reject_knock(&request.knock_id, &caller.user_id).await),
        Err(refused) => refused,
    }
}

pub(in crate::admin_dispatch) async fn delete(args: JsonValue) -> GrimoireResponse<JsonValue> {
    match decode::<KnocksDeleteRequest>(args) {
        Ok(request) => to_value(knock::delete_knock(&request.knock_id).await),
        Err(refused) => refused,
    }
}

/// reject every pending knock. returns `{ rejected: <count> }`.
pub(in crate::admin_dispatch) async fn reject_all(caller: &Caller) -> GrimoireResponse<JsonValue> {
    to_value(knock::reject_all_knocks(&caller.user_id).await)
}
