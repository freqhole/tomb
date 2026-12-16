//! the signed-in account's own handlers: route metadata, plus haruspex's
//! `ProfileApi` over grimoire's stores.

use crate::api_registry::{Domain, Method, RouteAuth, RouteInfo};
use crate::database;
use crate::error::ErrorDetail;
use crate::offal::caller::Caller;
use crate::response::GrimoireResponse;
use crate::users::{UpdatePasskeyNameRequest, WebAuthnService};
use crate::wordlist::generate_codes;
use haruspex::account::sqlite::SqliteAccountStore;
use haruspex::api::profile::ProfileApi;
use haruspex::auth::sqlite::SqliteAuthStore;
use haruspex::invite::code::CodeStyle;
use haruspex::invite::sqlite::SqliteInviteStore;
use serde_json::Value as JsonValue;

const fn route(
    name: &'static str,
    path: &'static str,
    method: Method,
    request_type: &'static str,
    response_type: &'static str,
    auth: RouteAuth,
) -> RouteInfo {
    RouteInfo {
        name,
        path,
        method,
        domain: Domain::Auth,
        request_type,
        response_type,
        auth,
    }
}

const JSON: &str = "serde_json::Value";

/// route metadata for the auth domain
pub const ROUTES: &[RouteInfo] = &[
    route(
        "whoami",
        "/api/auth/whoami",
        Method::GET,
        "String",
        "WhoAmIResponse",
        RouteAuth::Authenticated,
    ),
    route(
        "logout",
        "/api/auth/logout",
        Method::POST,
        "String",
        JSON,
        RouteAuth::Authenticated,
    ),
    route(
        "api_key_status",
        "/api/auth/api-key/status",
        Method::GET,
        "String",
        "ApiKeyStatusResponse",
        RouteAuth::Authenticated,
    ),
    route(
        "regenerate_api_key",
        "/api/auth/api-key/regenerate",
        Method::POST,
        "String",
        "ApiKeyRegenerateResponse",
        RouteAuth::Authenticated,
    ),
    route(
        "redeem_invite",
        "/api/auth/invite",
        Method::POST,
        "RedeemInviteRequest",
        JSON,
        RouteAuth::Public,
    ),
    // webauthn routes
    route(
        "register_start",
        "/api/auth/webauthn/register/start",
        Method::POST,
        "RegisterStartRequest",
        JSON,
        RouteAuth::Public,
    ),
    route(
        "register_finish",
        "/api/auth/webauthn/register/finish",
        Method::POST,
        JSON,
        JSON,
        RouteAuth::Public,
    ),
    route(
        "login_start",
        "/api/auth/webauthn/login/start",
        Method::POST,
        "StartLoginRequest",
        JSON,
        RouteAuth::Public,
    ),
    route(
        "login_finish",
        "/api/auth/webauthn/login/finish",
        Method::POST,
        JSON,
        JSON,
        RouteAuth::Public,
    ),
    // passkey management - owner-only: users can only manage their own credentials
    route(
        "list_passkeys",
        "/api/auth/webauthn/passkeys",
        Method::GET,
        "String",
        "Vec<PasskeyCredentialSummary>",
        RouteAuth::Owner,
    ),
    route(
        "delete_passkey",
        "/api/auth/webauthn/passkeys/delete",
        Method::POST,
        "DeletePasskeyRequest",
        JSON,
        RouteAuth::Owner,
    ),
    route(
        "link_node",
        "/api/auth/webauthn/link-node",
        Method::POST,
        "LinkNodeRequest",
        JSON,
        RouteAuth::Owner,
    ),
    // profile - authenticated users managing their own account
    route(
        "update_username",
        "/api/auth/profile/update-username",
        Method::POST,
        "UpdateUsernameRequest",
        "WhoAmIResponse",
        RouteAuth::Authenticated,
    ),
    route(
        "generate_self_account_link",
        "/api/auth/profile/generate-invite",
        Method::POST,
        "String",
        "SelfAccountLinkResponse",
        RouteAuth::Authenticated,
    ),
    route(
        "list_own_invites",
        "/api/auth/profile/invites",
        Method::GET,
        "String",
        "Vec<SelfAccountLinkResponse>",
        RouteAuth::Authenticated,
    ),
    route(
        "revoke_own_invite",
        "/api/auth/profile/invites/revoke",
        Method::POST,
        "RevokeOwnInviteRequest",
        JSON,
        RouteAuth::Authenticated,
    ),
    route(
        "update_passkey_name",
        "/api/auth/profile/passkey-name",
        Method::POST,
        "UpdatePasskeyNameRequest",
        JSON,
        RouteAuth::Authenticated,
    ),
];

fn new_codes(word_count: usize, count: u32) -> GrimoireResponse<Vec<String>> {
    generate_codes(CodeStyle::Words(word_count), count)
}

/// run one profile operation against freshly opened stores.
macro_rules! profile {
    ($api:ident => $call:expr) => {{
        let pool = match database::connect_haruspex().await {
            Ok(pool) => pool,
            Err(error) => {
                return GrimoireResponse::failure(
                    "failed to open the account store",
                    vec![ErrorDetail::new(
                        "database_error",
                        "Database Error",
                        error.to_string(),
                    )],
                )
            }
        };
        let accounts = SqliteAccountStore::new(pool.clone());
        let keys = SqliteAuthStore::new(pool.clone());
        let invites = SqliteInviteStore::new(pool);
        let $api = ProfileApi {
            accounts: &accounts,
            keys: &keys,
            invites: &invites,
            new_codes: &new_codes,
        };
        $call.await
    }};
}

/// path: GET /api/auth/whoami
pub async fn me(caller: &Caller, _body: JsonValue) -> GrimoireResponse<JsonValue> {
    profile!(api => api.whoami_json(caller))
}

/// logout - stub for offal (actual session handling is transport-specific): in
/// a Tauri/IPC context it is client-side state only
///
/// path: POST /api/auth/logout
pub async fn logout(_caller: &Caller, _body: JsonValue) -> GrimoireResponse<JsonValue> {
    GrimoireResponse::success(
        "logged out successfully",
        serde_json::json!({ "message": "logged out successfully" }),
    )
}

/// path: POST /api/auth/api-key/regenerate
pub async fn regenerate_api_key(caller: &Caller, _body: JsonValue) -> GrimoireResponse<JsonValue> {
    profile!(api => api.regenerate_api_key_json(caller))
}

/// path: GET /api/auth/api-key/status
pub async fn api_key_status(caller: &Caller, _body: JsonValue) -> GrimoireResponse<JsonValue> {
    profile!(api => api.api_key_status_json(caller))
}

/// redeem an invite code (public endpoint): a regular code creates an
/// account, an account-link code signs in the linked one, and a P2P node id
/// becomes a device of the account.
///
/// path: POST /api/auth/invite
pub async fn redeem_invite(_caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    profile!(api => api.redeem_invite_json(body))
}

/// path: POST /api/auth/profile/update-username
pub async fn update_username(caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    profile!(api => api.update_username_json(caller, body))
}

/// path: POST /api/auth/profile/generate-invite
pub async fn generate_self_account_link(
    caller: &Caller,
    _body: JsonValue,
) -> GrimoireResponse<JsonValue> {
    profile!(api => api.generate_self_link_json(caller))
}

/// path: GET /api/auth/profile/invites
pub async fn list_own_invites(caller: &Caller, _body: JsonValue) -> GrimoireResponse<JsonValue> {
    profile!(api => api.list_own_invites_json(caller))
}

/// path: POST /api/auth/profile/invites/revoke
pub async fn revoke_own_invite(caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    profile!(api => api.revoke_own_invite_json(caller, body))
}

/// update the name on one of the caller's passkeys
///
/// path: POST /api/auth/profile/passkey-name
pub async fn update_passkey_name(caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    let request: UpdatePasskeyNameRequest = match haruspex::api::decode(body) {
        Ok(request) => request,
        Err(refused) => return refused,
    };
    let name = request.name.as_deref().filter(|name| !name.is_empty());
    WebAuthnService::new()
        .update_passkey_name(&request.credential_id, &caller.user_id, name)
        .await
        .map(|_| JsonValue::Null)
}
