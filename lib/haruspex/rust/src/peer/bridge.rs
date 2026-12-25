//! a shell-neutral bridge from a webview (or any remote caller) to one `PeerCore`. a shell needs
//! two pieces: forward each request to `PeerBridge::handle` and its reply back, and forward
//! `changed_event()` whenever `PeerOptions::on_change` fires. no haruspex logic and no per-method
//! code lives in a shell. the typescript side is `createRemotePeer` on the peer subpath.
//!
//! the contract, json with camelCase names equal to the typescript `Peer` facade's:
//! - request `{ "method": string, "params": object }`
//! - reply `{ "ok": true, "value": ... }` or `{ "ok": false, "error": { "code", "message" } }`,
//!   where `code` is `not_implemented` (with `capability`), `invalid_profile` (with
//!   `profileError`), `limit_reached` (with `limit`, `max` and `current`), `refused`, `failed`,
//!   `bad_request` or `unknown_method`
//! - event `{ "type": "changed" }`; the caller then asks for `snapshot` again
//! - methods: `snapshot`, `addFriend {to, introduction?}`, `respondToRequest {requestId, action}`,
//!   `manageFriend {personId, action, value?}`, `unblock {personId}`,
//!   `setReachability {reachability}`, `setPresenceAudience {audience}`, `profileGet`,
//!   `settings_get`, `settings_update {patch}`, `profileUpdate {patch}`, `groupCreate`, `groupRename`, `groupSetAvatar`, `groupInvite`,
//!   `groupRemoveMember`, `groupDelete`, `groupRespondToInvite`, `groupLeave`
//! - `snapshot` answers the raw records, not view-models: `{ key, name, edges, pendingRequests,
//!   outboundRequests, online, connection, audience, reachability, settings, findings, profile, avatars,
//!   friendProfileExt, versionNotices, groups, limits }`, records in their wire format; `limits` is
//!   the effective limit per camelCase name, and the projector counts `current` from the records.
//!   the typescript projector builds the view-models, so they are written once.
//!
//! the whole tauri shell (tauri 2; the webview passes `invoke` and `listen` to createRemotePeer):
//!
//! ```text
//! use std::sync::Arc;
//! use haruspex::peer::{changed_event, PeerBridge, PeerCore, PeerOptions};
//! use tauri::{Emitter, Manager, State};
//!
//! #[tauri::command]
//! async fn peer_call(bridge: State<'_, PeerBridge>, request: serde_json::Value) -> Result<serde_json::Value, ()> {
//!     Ok(bridge.handle(request).await)
//! }
//!
//! pub fn run(options: impl FnOnce() -> PeerOptions + Send + 'static) {
//!     tauri::Builder::default()
//!         .setup(|app| {
//!             let handle = app.handle().clone();
//!             let mut options = options();
//!             options.on_change = Some(Arc::new(move || { let _ = handle.emit("peer", changed_event()); }));
//!             let core = tauri::async_runtime::block_on(async { PeerCore::open(options) })?;
//!             app.manage(PeerBridge::new(core));
//!             Ok(())
//!         })
//!         .invoke_handler(tauri::generate_handler![peer_call])
//!         .run(tauri::generate_context!())
//!         .expect("tauri failed to start");
//! }
//! // webview: createRemotePeer({ call: (request) => invoke("peer_call", { request }),
//! //   onEvent: (listener) => { const off = listen("peer", (e) => listener(e.payload)); return () => void off.then((stop) => stop()); } })
//! ```
//!
//! the whole electron shell (`peer` is any node binding over `PeerBridge::handle` and `on_change`):
//!
//! ```text
//! // main.js
//! const { app, BrowserWindow, ipcMain } = require("electron");
//! const peer = require("./peer.node");
//! app.whenReady().then(() => {
//!   const win = new BrowserWindow({ webPreferences: { preload: `${__dirname}/preload.js` } });
//!   ipcMain.handle("peer:call", (_event, request) => peer.handle(request));
//!   peer.onChange((event) => win.webContents.send("peer:event", event));
//!   win.loadFile("index.html");
//! });
//! // preload.js
//! const { contextBridge, ipcRenderer } = require("electron");
//! contextBridge.exposeInMainWorld("peerChannel", {
//!   call: (request) => ipcRenderer.invoke("peer:call", request),
//!   onEvent: (listener) => {
//!     const forward = (_event, event) => listener(event);
//!     ipcRenderer.on("peer:event", forward);
//!     return () => ipcRenderer.off("peer:event", forward);
//!   },
//! });
//! // renderer: const peer = createRemotePeer(window.peerChannel);
//! ```

use std::{future::Future, pin::Pin};

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{
    identity::PeerKey,
    protocol::GroupAnswer,
    social::{
        parse_presence_audience, FriendRequestStatus, LimitReached, PresenceAudience, Reachability,
        RequestId, SocialError, SocialLimitName,
    },
};

use super::{
    bootstrap::{Bootstrap, BootstrapError, BootstrapState},
    core::link_words,
    DeviceChangeRefusal, DeviceLinkError, GroupCreateOptions, GroupError, PeerCore, PeerDeviceLink,
    PeerError, ProfilePatch, SettingName, SettingsPatch,
};

type Reply<'a> = Pin<Box<dyn Future<Output = Result<Value, BridgeError>> + Send + 'a>>;
type Method = for<'a> fn(&'a PeerCore, Value) -> Reply<'a>;

// one line per method; adding a method is one line here and one handler below.
const METHODS: &[(&str, Method)] = &[
    ("snapshot", |core, _| Box::pin(snapshot(core))),
    ("addFriend", |core, params| {
        Box::pin(add_friend(core, params))
    }),
    ("respondToRequest", |core, params| {
        Box::pin(respond(core, params))
    }),
    ("manageFriend", |core, params| {
        Box::pin(manage(core, params))
    }),
    ("unblock", |core, params| Box::pin(unblock(core, params))),
    ("setReachability", |core, params| {
        Box::pin(set_reachability(core, params))
    }),
    ("setPresenceAudience", |core, params| {
        Box::pin(set_audience(core, params))
    }),
    ("settings_get", |core, _| Box::pin(settings_get(core))),
    ("settings_update", |core, params| {
        Box::pin(settings_update(core, params))
    }),
    ("profileGet", |core, _| Box::pin(profile_get(core))),
    ("profileUpdate", |core, params| {
        Box::pin(profile_update(core, params))
    }),
    ("groupCreate", |core, params| {
        Box::pin(group_create(core, params))
    }),
    ("groupRename", |core, params| {
        Box::pin(group_rename(core, params))
    }),
    ("groupSetAvatar", |core, params| {
        Box::pin(group_set_avatar(core, params))
    }),
    ("groupInvite", |core, params| {
        Box::pin(group_invite(core, params))
    }),
    ("groupRemoveMember", |core, params| {
        Box::pin(group_remove_member(core, params))
    }),
    ("groupDelete", |core, params| {
        Box::pin(group_delete(core, params))
    }),
    ("groupRespondToInvite", |core, params| {
        Box::pin(group_respond_to_invite(core, params))
    }),
    ("groupLeave", |core, params| {
        Box::pin(group_leave(core, params))
    }),
    ("openLinkOffer", |_, _| {
        Box::pin(async { Err(BridgeError::not_implemented("deviceLink")) })
    }),
    ("linkNewDevice", |core, params| {
        Box::pin(link_new_device(core, params))
    }),
    ("deviceLinkRead", |core, params| {
        Box::pin(async move { Ok(read_link(&current_link(core, params)?)) })
    }),
    ("deviceLinkConfirm", |core, params| {
        Box::pin(async move { confirm_link(core, params) })
    }),
    ("deviceLinkCancel", |core, params| {
        Box::pin(async move {
            current_link(core, params)?.cancel();
            Ok(Value::Null)
        })
    }),
    ("removeDevice", |core, params| {
        Box::pin(change_device(core, params, false))
    }),
    ("restoreDevice", |core, params| {
        Box::pin(change_device(core, params, true))
    }),
];

/// a stable error for the reply; `code` is what a caller branches on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, thiserror::Error)]
#[error("{code}: {message}")]
#[non_exhaustive]
pub struct BridgeError {
    pub code: &'static str,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capability: Option<&'static str>,
    #[serde(rename = "profileError", skip_serializing_if = "Option::is_none")]
    pub profile_error: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field: Option<super::bootstrap::ProfileField>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub setting: Option<SettingName>,
    /// with code `limit_reached`: which limit, its maximum and the count it was checked against.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<SocialLimitName>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current: Option<usize>,
}

impl BridgeError {
    fn new(code: &'static str, message: impl ToString) -> Self {
        Self {
            code,
            message: message.to_string(),
            capability: None,
            profile_error: None,
            field: None,
            setting: None,
            limit: None,
            max: None,
            current: None,
        }
    }

    fn limit_reached(limited: LimitReached) -> Self {
        Self {
            limit: Some(limited.limit),
            max: Some(limited.max),
            current: Some(limited.current),
            ..Self::new("limit_reached", limited)
        }
    }

    fn not_implemented(capability: &'static str) -> Self {
        Self {
            capability: Some(capability),
            ..Self::new(
                "not_implemented",
                format!("{capability} is not implemented"),
            )
        }
    }
}

impl From<PeerError> for BridgeError {
    fn from(error: PeerError) -> Self {
        let code = match &error {
            PeerError::InvalidProfile(error) => {
                let code = error.code();
                return Self {
                    profile_error: Some(code),
                    ..Self::new("invalid_profile", format!("profile not changed: {code}"))
                };
            }
            PeerError::SettingLocked { setting, .. } => {
                return Self {
                    setting: Some(*setting),
                    ..Self::new("locked", error)
                };
            }
            PeerError::LimitReached(limited) => return Self::limit_reached(*limited),
            PeerError::Refused(_) | PeerError::Invalid(_) => "refused",
            PeerError::Social(SocialError::Store(_)) => "failed",
            PeerError::Social(_) => "refused",
            PeerError::DeviceChange(reason) => match reason {
                DeviceChangeRefusal::NotActive => "not_active",
                DeviceChangeRefusal::WouldLeaveNoDevices => "would_leave_no_devices",
                DeviceChangeRefusal::Refused => "refused",
            },
            _ => "failed",
        };
        Self::new(code, error)
    }
}

/// the event a shell forwards each time `PeerOptions::on_change` fires.
pub fn changed_event() -> Value {
    json!({ "type": "changed" })
}

pub struct PeerBridge {
    target: Target,
}

enum Target {
    Peer(PeerCore),
    Bootstrap(Bootstrap),
}

type BootstrapMethod = for<'a> fn(&'a Bootstrap, Value) -> Reply<'a>;

const BOOTSTRAP_METHODS: &[(&str, BootstrapMethod)] = &[
    ("bootstrap_state", |bootstrap, _| {
        Box::pin(async { bootstrap_state(bootstrap) })
    }),
    ("bootstrap_create_identity", |bootstrap, input| {
        Box::pin(async move {
            bootstrap
                .create_identity(params(input)?)
                .await
                .map_err(bootstrap_error)?;
            Ok(Value::Null)
        })
    }),
    ("bootstrap_connect_existing", |bootstrap, _| {
        Box::pin(async {
            bootstrap
                .connect_existing()
                .await
                .map(Value::String)
                .map_err(bootstrap_error)
        })
    }),
    ("bootstrap_confirm_link", |bootstrap, input| {
        Box::pin(async move {
            #[derive(Deserialize)]
            struct Confirmation {
                offer: String,
                accepted: bool,
            }
            let Confirmation { offer, accepted } = params(input)?;
            bootstrap
                .confirm_offer(Some(&offer), accepted)
                .map_err(bootstrap_error)?;
            Ok(Value::Null)
        })
    }),
    ("bootstrap_cancel", |bootstrap, _| {
        Box::pin(async {
            bootstrap.cancel().await.map_err(bootstrap_error)?;
            Ok(Value::Null)
        })
    }),
];

fn bootstrap_error(error: BootstrapError) -> BridgeError {
    let mut reply = BridgeError::new(error.code(), &error);
    if let BootstrapError::InvalidProfile { field, error } = error {
        reply.field = Some(field);
        reply.message = error;
    }
    reply
}

fn bootstrap_state(bootstrap: &Bootstrap) -> Result<Value, BridgeError> {
    let mut state = match bootstrap.state() {
        BootstrapState::Checking => json!({ "phase": "checking" }),
        BootstrapState::Empty => json!({ "phase": "empty" }),
        BootstrapState::Creating => json!({ "phase": "creating" }),
        BootstrapState::Linking { offer } => json!({ "phase": "linking", "offer": offer }),
        BootstrapState::Ready { .. } => json!({ "phase": "ready" }),
        BootstrapState::Failed { error } => json!({ "phase": "failed", "error": error }),
    };
    state["capabilities"] = json!({ "connectExisting": bootstrap.can_connect(), "restore": false });
    Ok(state)
}

impl PeerBridge {
    pub fn new(core: PeerCore) -> Self {
        Self {
            target: Target::Peer(core),
        }
    }

    pub fn from_bootstrap(bootstrap: Bootstrap) -> Self {
        Self {
            target: Target::Bootstrap(bootstrap),
        }
    }

    /// closes the active peer and its transport.
    pub async fn shutdown(&self) -> Result<(), BridgeError> {
        match &self.target {
            Target::Peer(core) => core
                .shutdown()
                .await
                .map_err(|error| BridgeError::new("failed", error)),
            Target::Bootstrap(bootstrap) => bootstrap.shutdown().await.map_err(bootstrap_error),
        }
    }

    pub async fn call(&self, method: &str, params: Value) -> Result<Value, BridgeError> {
        match &self.target {
            Target::Peer(core) => call(core, method, params).await,
            Target::Bootstrap(bootstrap) => {
                if let Some((_, run)) = BOOTSTRAP_METHODS.iter().find(|(name, _)| *name == method) {
                    return run(bootstrap, params).await;
                }
                match bootstrap.state() {
                    BootstrapState::Ready { peer } => call(&peer, method, params).await,
                    _ if METHODS.iter().any(|(name, _)| *name == method) => {
                        Err(BridgeError::new("not_ready", "no peer is ready"))
                    }
                    _ => Err(unknown_method(method)),
                }
            }
        }
    }

    pub async fn snapshot(&self) -> Result<Value, BridgeError> {
        self.call("snapshot", Value::Null).await
    }

    pub async fn add_friend(
        &self,
        peer: PeerKey,
        introduction: Option<String>,
    ) -> Result<Value, BridgeError> {
        self.call(
            "addFriend",
            json!({
                "to": peer.canonical_text().unwrap_or_default(),
                "introduction": introduction,
            }),
        )
        .await
    }

    pub async fn accept_request(&self, request_id: &str) -> Result<Value, BridgeError> {
        self.respond_request(request_id, "accept").await
    }

    pub async fn decline_request(&self, request_id: &str) -> Result<Value, BridgeError> {
        self.respond_request(request_id, "decline").await
    }

    pub async fn block_peer(&self, peer: PeerKey) -> Result<Value, BridgeError> {
        self.call(
            "manageFriend",
            json!({
                "personId": peer.canonical_text().unwrap_or_default(),
                "action": "block",
            }),
        )
        .await
    }

    pub async fn profile_get(&self) -> Result<Value, BridgeError> {
        self.call("profileGet", Value::Null).await
    }

    pub async fn profile_set_name(&self, name: String) -> Result<Value, BridgeError> {
        self.call("profileUpdate", json!({ "patch": { "name": name } }))
            .await
    }

    pub async fn profile_set_bio(&self, bio: Option<String>) -> Result<Value, BridgeError> {
        self.call("profileUpdate", json!({ "patch": { "bio": bio } }))
            .await
    }

    async fn respond_request(&self, request_id: &str, action: &str) -> Result<Value, BridgeError> {
        self.call(
            "respondToRequest",
            json!({ "requestId": request_id, "action": action }),
        )
        .await
    }

    /// answers a request envelope with a reply envelope; never fails and never panics.
    pub async fn handle(&self, request: Value) -> Value {
        reply(match decode_request(request) {
            Ok(request) => self.call(&request.method, request.params).await,
            Err(error) => Err(error),
        })
    }
}

pub(crate) async fn call(
    core: &PeerCore,
    method: &str,
    params: Value,
) -> Result<Value, BridgeError> {
    let (_, run) = METHODS
        .iter()
        .find(|(name, _)| *name == method)
        .ok_or_else(|| unknown_method(method))?;
    run(core, params).await
}

fn unknown_method(method: &str) -> BridgeError {
    BridgeError::new("unknown_method", format!("unknown method {method}"))
}

#[derive(Deserialize)]
struct Request {
    method: String,
    #[serde(default)]
    params: Value,
}

fn decode_request(request: Value) -> Result<Request, BridgeError> {
    serde_json::from_value(request).map_err(|error| BridgeError::new("bad_request", error))
}

#[cfg(any(test, feature = "test-utils"))]
pub(crate) async fn handle(core: &PeerCore, request: Value) -> Value {
    reply(match decode_request(request) {
        Ok(request) => call(core, &request.method, request.params).await,
        Err(error) => Err(error),
    })
}

fn reply(result: Result<Value, BridgeError>) -> Value {
    match result {
        Ok(value) => json!({ "ok": true, "value": value }),
        Err(error) => json!({ "ok": false, "error": error }),
    }
}

fn params<T: DeserializeOwned>(params: Value) -> Result<T, BridgeError> {
    serde_json::from_value(params).map_err(|error| BridgeError::new("bad_request", error))
}

fn person(text: &str) -> Result<PeerKey, BridgeError> {
    PeerKey::parse(text).map_err(|_| BridgeError::new("refused", "invalid peer key"))
}

fn done(result: Result<(), PeerError>) -> Result<Value, BridgeError> {
    result.map(|()| Value::Null).map_err(BridgeError::from)
}

async fn snapshot(core: &PeerCore) -> Result<Value, BridgeError> {
    let snapshot = core.snapshot().await?;
    let social = &snapshot.social;
    let mut online: Vec<_> = snapshot.online.iter().collect();
    online.sort_by_key(|key| key.canonical_text().ok());
    let mut value = json!({
        "key": social.local_peer,
        "deviceKey": snapshot.device_key,
        "name": snapshot.name,
        "connection": "online",
        "edges": social.edges,
        "pendingRequests": social.pending_requests,
        "outboundRequests": social.outbound_requests,
        "online": online,
        "profile": snapshot.profile,
        "avatars": snapshot.avatars,
        "friendProfileExt": snapshot.friend_profile_ext,
        "friendStatus": snapshot.friend_status,
        "versionNotices": snapshot.version_notices,
        "groups": snapshot.groups,
        "limits": snapshot.limits.effective,
        "settings": snapshot.settings,
        "audience": match snapshot.audience {
            PresenceAudience::Friends => "friends",
            PresenceAudience::Everyone => "everyone",
            PresenceAudience::Nobody => "nobody",
        },
        "reachability": match snapshot.reachability {
            Reachability::Open => "open",
            Reachability::Friends => "friends",
            Reachability::Nobody => "nobody",
        },
        "findings": snapshot.findings.iter()
            .map(|finding| json!({ "code": finding.code, "detail": finding.detail }))
            .collect::<Vec<_>>(),
    });
    // group pictures by hash; absent while this peer holds no group with a picture.
    if !snapshot.group_avatars.is_empty() {
        value["groupAvatars"] = json!(snapshot.group_avatars);
    }
    Ok(value)
}

async fn change_device(core: &PeerCore, value: Value, restore: bool) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    struct Device {
        key: String,
    }
    if !core.devices_configured() {
        return Err(BridgeError::not_implemented("deviceOps"));
    }
    let key = person(&params::<Device>(value)?.key)?;
    done(if restore {
        core.restore_device(&key).await
    } else {
        core.remove_device(&key).await
    })
}

async fn link_new_device(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Offer {
        offer_text: String,
    }
    let offer = params::<Offer>(value)?;
    let link = core
        .link_new_device(&offer.offer_text, None)
        .map_err(|error| {
            let code = match error {
                DeviceLinkError::Busy => "busy",
                DeviceLinkError::BadOffer => "bad_offer",
                DeviceLinkError::Expired => "expired",
                DeviceLinkError::NotConfigured => {
                    return BridgeError::not_implemented("deviceLink");
                }
            };
            BridgeError::new(code, error)
        })?;
    Ok(read_link(&link))
}

fn current_link(core: &PeerCore, value: Value) -> Result<PeerDeviceLink, BridgeError> {
    #[derive(Deserialize)]
    struct Link {
        id: String,
    }
    let params: Link = params(value)?;
    core.device_link()
        .filter(|link| link.id() == params.id)
        .ok_or_else(|| BridgeError::new("refused", "no matching device link"))
}

fn confirm_link(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    let ok = value["ok"]
        .as_bool()
        .ok_or_else(|| BridgeError::new("bad_request", "expected a link confirmation"))?;
    current_link(core, value)?
        .confirm(ok)
        .then_some(Value::Null)
        .ok_or_else(|| BridgeError::new("refused", "device link does not accept confirmation"))
}

fn read_link(link: &PeerDeviceLink) -> Value {
    let state = link.state();
    json!({ "id": link.id(), "state": state, "words": link_words(&state) })
}

async fn profile_get(core: &PeerCore) -> Result<Value, BridgeError> {
    serde_json::to_value(core.profile_get().await?)
        .map_err(|error| BridgeError::new("failed", error))
}

async fn profile_update(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    struct Params {
        patch: ProfilePatch,
    }
    let Params { patch } = params(value)?;
    done(core.profile_update(patch).await)
}

async fn add_friend(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    struct Params {
        to: String,
        introduction: Option<String>,
    }
    let Params { to, introduction } = params(value)?;
    done(core.add_friend(person(&to)?, introduction).await)
}

async fn respond(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    enum Action {
        Accept,
        Decline,
        Block,
        Ignore,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Params {
        request_id: String,
        action: Action,
    }
    let Params { request_id, action } = params(value)?;
    let accept = match action {
        Action::Ignore => return Err(BridgeError::not_implemented("respondToRequest")),
        Action::Block => None,
        Action::Accept => Some(true),
        Action::Decline => Some(false),
    };
    let snapshot = core.snapshot().await?.social;
    let from = snapshot
        .pending_requests
        .iter()
        .find(|record| {
            record.envelope.id == request_id
                && record.envelope.deleted_at.is_none()
                && record.body.status == FriendRequestStatus::Pending
        })
        .map(|record| record.body.from.key.clone())
        .ok_or_else(|| BridgeError::new("refused", "no such pending request"))?;
    let id = RequestId::new(request_id).map_err(|error| BridgeError::new("bad_request", error))?;
    done(match accept {
        Some(true) => core.accept_request(&from, &id).await,
        Some(false) => core.decline_request(&from, &id).await,
        None => core.block(&from).await,
    })
}

async fn manage(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    enum Action {
        Alias,
        Tag,
        Untag,
        Block,
        Remove,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Params {
        person_id: String,
        action: Action,
        value: Option<String>,
    }
    let Params {
        person_id,
        action,
        value,
    } = params(value)?;
    let peer = person(&person_id)?;
    let value = value.as_deref();
    done(match action {
        Action::Alias => core.set_alias(&peer, value).await,
        Action::Tag => core.add_tag(&peer, value.unwrap_or_default()).await,
        Action::Untag => core.remove_tag(&peer, value.unwrap_or_default()).await,
        Action::Block => core.block(&peer).await,
        Action::Remove => core.remove_friend(&peer).await,
    })
}

async fn unblock(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Params {
        person_id: String,
    }
    let Params { person_id } = params(value)?;
    done(core.unblock(&person(&person_id)?).await)
}

async fn set_reachability(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    struct Params {
        reachability: Reachability,
    }
    let Params { reachability } = params(value)?;
    done(core.set_reachability(reachability).await)
}

async fn set_audience(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    struct Params {
        audience: Value,
    }
    let Params { audience } = params(value)?;
    done(
        core.set_presence_audience(parse_presence_audience(&audience))
            .await,
    )
}

async fn settings_get(core: &PeerCore) -> Result<Value, BridgeError> {
    serde_json::to_value(core.settings_get().await?)
        .map_err(|error| BridgeError::new("failed", error))
}

async fn settings_update(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    struct Params {
        patch: Value,
    }
    let Params { patch } = params(value)?;
    let patch: SettingsPatch = serde_json::from_value(patch).map_err(|_| {
        BridgeError::new("refused", "settings not changed: unknown setting or answer")
    })?;
    done(core.settings_update(patch).await)
}

async fn group_create(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    struct Params {
        name: String,
        #[serde(default)]
        options: GroupCreateOptions,
    }
    let Params { name, options } = params(value)?;
    core.create_group(&name, options)
        .await
        .map(Value::String)
        .map_err(group_error)
}

async fn group_rename(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Params {
        group_id: String,
        name: String,
    }
    let Params { group_id, name } = params(value)?;
    group_done(core.rename_group(&group_id, &name).await)
}

async fn group_set_avatar(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Params {
        group_id: String,
        picture: Option<String>,
    }
    let Params { group_id, picture } = params(value)?;
    group_done(core.set_group_avatar(&group_id, picture.as_deref()).await)
}

async fn group_invite(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Params {
        group_id: String,
        friend: String,
    }
    let Params { group_id, friend } = params(value)?;
    core.invite_to_group(&group_id, person(&friend)?)
        .await
        .map(Value::String)
        .map_err(group_error)
}

async fn group_remove_member(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Params {
        group_id: String,
        friend: String,
    }
    let Params { group_id, friend } = params(value)?;
    group_done(core.remove_group_member(&group_id, person(&friend)?).await)
}

async fn group_delete(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Params {
        group_id: String,
    }
    let Params { group_id } = params(value)?;
    group_done(core.delete_group(&group_id).await)
}

async fn group_respond_to_invite(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Params {
        invite_id: String,
        answer: GroupAnswer,
    }
    let Params { invite_id, answer } = params(value)?;
    group_done(core.respond_to_group_invite(&invite_id, answer).await)
}

async fn group_leave(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Params {
        group_id: String,
    }
    let Params { group_id } = params(value)?;
    group_done(core.leave_group(&group_id).await)
}

fn group_done(result: Result<(), GroupError>) -> Result<Value, BridgeError> {
    result.map(|()| Value::Null).map_err(group_error)
}

fn group_error(error: GroupError) -> BridgeError {
    match error.limit {
        Some(limited) => BridgeError::limit_reached(limited),
        None => BridgeError::new(error.code.as_str(), error.detail),
    }
}
