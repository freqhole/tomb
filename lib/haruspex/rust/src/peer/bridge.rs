//! a shell-neutral bridge from a webview (or any remote caller) to one `PeerCore`. a shell needs
//! two pieces: forward each request to `PeerBridge::handle` and its reply back, and forward
//! `changed_event()` whenever `PeerOptions::on_change` fires. forward `outbox.changed` using
//! `PeerBridge::subscribe_outbox` once the peer is ready, and inbox/notification events using
//! `PeerBridge::subscribe_events`. no haruspex logic and no per-method
//! code lives in a shell. the typescript side is `createRemotePeer` on the peer subpath.
//!
//! the contract, json with camelCase names equal to the typescript `Peer` facade's:
//! - request `{ "method": string, "params": object }`
//! - reply `{ "ok": true, "value": ... }` or `{ "ok": false, "error": { "code", "message" } }`,
//!   where `code` is `not_implemented` (with `capability`), `invalid_profile` (with
//!   `profileError`), `limit_reached` (with `limit`, `max` and `current`), `refused`, `failed`,
//!   `bad_request` or `unknown_method`
//! - event `{ "type": "changed" }`; the caller then asks for `snapshot` again
//! - `registerApp {app}`, `listApps`, `updateApp {id, patch}`, `removeApp {id}` return the
//!   `PeerApps` result inside the bridge reply; only transport and request errors use `BridgeError`.
//!   `snapshot.appVisibility: true` confirms that registration and update honor optional
//!   `visibility` (`public` or `invite_only`). `registeredApps` is local registry metadata,
//!   not evidence of anyone's access.
//! - `access_knock {to, scope, message?, app?}` and `access_answer {id, decision, options?}`.
//!   `consent_request {app, scopes, reason}`, `consent_grant {id, access, expiresAt?}`,
//!   `consent_decline {id}`, `consent_revoke {app}` are for the trusted peer shell.
//!   `snapshot.access` and `snapshot.registeredApps` are always present, including when empty, so
//!   callers can distinguish supported empty app/access state from an older bridge. scoped app
//!   reads are not on this bridge: they require a host-bound app principal.
//! - `administeredResources {}` and `admin {resource, request}` use the authenticated
//!   peer's local authority binding. `admin {authority, resource, request}` sends one app
//!   operation to that exact device without an `open` probe, retry or local fallback.
//!   `request.kind` selects the typed operation.
//! - `linkedHostedApps {device}` reads app routes from one active device in `snapshot.devices`
//!   over authenticated sibling sync. the snapshot itself does not fetch or cache these routes.
//! - `snapshot.localAppHosts` names app handlers attached by trusted local composition.
//!   `local_app_call {app, body}` calls one directly as the active local peer, never over
//!   app data. an app registration, membership or admin role does not attach a handler.
//! - `app_send {app, to, body}` sends direct app data and answers `"delivered"`, `"unreachable"`
//!   or `"refused"`; `app_subscribe {app}` and `app_unsubscribe {app}` turn the event
//!   `{ type: "app.data", item: { app, from, body } }` on and off, where `from` is the
//!   transport-authenticated sender. the app is a namespace; the app checks access for `from`.
//! - `outboxList {kind?, status?, target?, limit?, after?}` returns `{ items, next }`;
//!   `outboxEnqueue {id, kind, target, payloadRef, expiresAt?}`, `outboxRetry {id}` and
//!   `outboxCancel {id}` return the item. an `outbox.changed` event includes the changed `item`.
//!   `groupInvite` returns its id as before, or `{ value: id, queued: true }` when queued.
//! - `inbox_list {kind?, state?, app?, handled?, limit?, after?}` returns `{ items, total, next }`;
//!   `inbox_act {id, action}`, `inbox_set_state {id, state}`, `inbox_dismiss_all {filter?}`,
//!   `inbox_undo {token}`. bulk dismissal returns a one-shot `{ token, undoMs }`.
//! - `shares_list {app?, unread?, dismissed?, limit?, after?}`, `shares_mark_read {id}`,
//!   `shares_dismiss {id}`, `shares_restore {id}`, `shares_send {draft}`. send confirms direct
//!   inbox intake and does not enqueue a relay fallback.
//! - `notifications_list`, `notifications_mark_read {entryId}`, `notifications_policy` and
//!   `notifications_mark_all_read {filter?}`, `notifications_set_policy {policy}`. predicates run on the caller side; events are
//!   `{ type: "inbox.entry", entry }` and `{ type: "notification", notification }`.
//!   an intake host sharing an active peer's inbox sets `LinkHostOptions::on_link_request`
//!   to `PeerCore::link_request_hook()`; a first-run bootstrap has no active inbox yet.
//! - `snapshot.deviceOps` and `snapshot.deviceLink`
//!   indicate device support, with `snapshot.devices` carrying the device history when configured.
//!   history includes `set`, `ops`, `frozen` and `rulesTooNew`; newer rules freeze the view.
//!   `removeDevice {key}` and `restoreDevice {key}` sign device ops.
//!   `renameDevice {key, label}` and `editDeviceAppearance {key, appearance}` edit private appearance.
//!   absent relay support returns `not_available` until its provider is configured.
//!   `backup_export_file {scope}` seals a `.haruspex-backup` file locally (no relay) and answers
//!   `{file, recoveryCode, scope, summary}`, with `file` as unpadded base64url.
//! - methods: `snapshot`, `addFriend {to, introduction?}`, `respondToRequest {requestId, action}`,
//!   `manageFriend {personId, action, value?}`, `unblock {personId}`,
//!   `setReachability {reachability}`, `setPresenceAudience {audience}`, `profileGet`,
//!   `settings_get`, `settings_update {patch}`, `profileUpdate {patch}`, `groupCreate`, `groupRename`, `groupSetAvatar`, `groupInvite`,
//!   `groupRemoveMember`, `groupDelete`, `groupRespondToInvite`, `groupLeave`
//! - `chat_threads`, `chat_messages {thread, before?, after?, limit}` (`{ items, next? }`, newest
//!   first), `chat_mark_read {thread, upTo}`, `chat_open {friend}`, `chat_send {thread, text, replyTo?}`,
//!   `chat_react {thread, message, key, on}`, `chat_edit {thread, message, text}`,
//!   `chat_remove {thread, message}`, local-only `chat_hide {thread, message}` and `chat_clear {thread}`;
//!   `snapshot.reactions` advertises reaction support. sealed send and mutation commands answer
//!   `unavailable` until a seal port is configured. events `chat.message` and
//!   `chat.status` and `chat.changed` carry `{ thread, message, status? }` in `item`.
//! - `snapshot` answers the raw records, not view-models: `{ key, name, edges, pendingRequests,
//!   outboundRequests, online, connection, audience, reachability, settings, findings, profile, avatars,
//!   friendProfileExt, versionNotices, groups, chat, sealStatus, sealed, devices, deviceOps, deviceLink, outbox, inbox,
//!   access, registeredApps, limits }`, records in their wire format; `limits` is the effective
//!   limit per camelCase name, and the projector counts `current` from the records. the typescript
//!   projector builds the view-models, so they are written once.
//!   the `"ignore"` action resolves locally without a reply. a `requests_suppressed` finding
//!   includes the count of subsequent requests dropped since the peer opened.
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

use std::{future::Future, pin::Pin, sync::Arc};

mod access;
pub(super) mod admin;
mod app_data;
#[cfg(feature = "backup")]
mod backup;
mod chat;
mod notifications;
mod shares;
pub(super) mod wire;

use wire::snapshot as snapshot_wire;

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{
    devices::{DeviceOpError, DeviceOpKind},
    identity::PeerKey,
    inbox::AppPatch,
    protocol::GroupAnswer,
    social::{
        parse_presence_audience, FriendRequestStatus, LimitReached, Reachability, RequestId,
        SocialError, SocialLimitName,
    },
};

use super::{
    bootstrap::{Bootstrap, BootstrapError, BootstrapState},
    core::link_words,
    AppError, AppRegistration, Cancel, DeviceChangeRefusal, DeviceLinkError, GroupCreateOptions,
    GroupError, OutboxDraft, OutboxFilter, PeerCore, PeerDeviceLink, PeerError, ProfilePatch,
    RelayUse, SettingName, SettingsPatch, StorageReportError,
};

type Reply<'a> = Pin<Box<dyn Future<Output = Result<Value, BridgeError>> + Send + 'a>>;
type Method = for<'a> fn(&'a PeerCore, Value) -> Reply<'a>;

// one line per method; adding a method is one line here and one handler below.
const METHODS: &[(&str, Method)] = &[
    ("invites_inspect", |core, input| {
        Box::pin(access::invite(core, input, false))
    }),
    ("invites_redeem", |core, input| {
        Box::pin(access::invite(core, input, true))
    }),
    ("snapshot", |core, _| Box::pin(snapshot(core, None))),
    ("inbox_list", |core, input| {
        Box::pin(notifications::list(core, input))
    }),
    ("inbox_act", |core, input| {
        Box::pin(notifications::act(core, input))
    }),
    ("inbox_set_state", |core, input| {
        Box::pin(notifications::set_state(core, input))
    }),
    ("shares_list", |core, input| {
        Box::pin(shares::list(core, input))
    }),
    ("shares_mark_read", |core, input| {
        Box::pin(shares::mark_read(core, input))
    }),
    ("shares_dismiss", |core, input| {
        Box::pin(shares::dismiss(core, input))
    }),
    ("shares_restore", |core, input| {
        Box::pin(shares::restore(core, input))
    }),
    ("shares_send", |core, input| {
        Box::pin(shares::send(core, input))
    }),
    ("notifications_list", |core, _| {
        Box::pin(notifications::notifications(core))
    }),
    ("notifications_mark_read", |core, input| {
        Box::pin(notifications::mark_read(core, input))
    }),
    ("notifications_mark_all_read", |core, input| {
        Box::pin(notifications::mark_all_read(core, input))
    }),
    #[cfg(feature = "backup")]
    ("backup_status", |core, _| Box::pin(backup::status(core))),
    #[cfg(feature = "backup")]
    ("backup_enable", |core, input| {
        Box::pin(backup::enable(core, input))
    }),
    #[cfg(feature = "backup")]
    ("backup_disable", |core, _| Box::pin(backup::disable(core))),
    #[cfg(feature = "backup")]
    ("backup_rotate", |core, _| Box::pin(backup::rotate(core))),
    #[cfg(feature = "backup")]
    ("backup_restore", |core, input| {
        Box::pin(backup::restore(core, input))
    }),
    #[cfg(feature = "backup")]
    ("backup_usage", |core, _| Box::pin(backup::usage(core))),
    #[cfg(feature = "backup")]
    ("backup_export_file", |core, input| {
        Box::pin(backup::export_file(core, input))
    }),
    #[cfg(feature = "backup")]
    ("backup_recovery_code", |core, _| {
        Box::pin(backup::recovery_code(core))
    }),
    #[cfg(feature = "backup")]
    ("backup_new_recovery_code", |core, _| {
        Box::pin(backup::new_recovery_code(core))
    }),
    #[cfg(feature = "backup")]
    ("backup_revoke_recovery_code", |core, _| {
        Box::pin(backup::revoke_recovery_code(core))
    }),
    #[cfg(feature = "backup")]
    ("backup_import_file", |core, input| {
        Box::pin(backup::import_file(core, input))
    }),
    #[cfg(feature = "backup")]
    ("backup_copies", |core, _| Box::pin(backup::copies(core))),
    #[cfg(feature = "backup")]
    ("backup_set_copy", |core, input| {
        Box::pin(backup::set_copy(core, input))
    }),
    #[cfg(feature = "backup")]
    ("backup_refresh_copies", |core, _| {
        Box::pin(backup::refresh_copies(core))
    }),
    #[cfg(feature = "backup")]
    ("backup_find_copy", |core, input| {
        Box::pin(backup::find_copy(core, input))
    }),
    ("notifications_policy", |core, _| {
        Box::pin(notifications::policy(core))
    }),
    ("notifications_set_policy", |core, input| {
        Box::pin(notifications::set_policy(core, input))
    }),
    ("notifications_set_context", |core, input| {
        Box::pin(notifications::set_context(core, input))
    }),
    ("outboxList", |core, value| {
        Box::pin(async move {
            let filter = if value.is_null() {
                OutboxFilter::default()
            } else {
                params(value)?
            };
            json_value(core.outbox().list(filter).await?)
        })
    }),
    ("outboxEnqueue", |core, value| {
        Box::pin(async move {
            let draft: OutboxDraft = params(value)?;
            json_value(core.outbox().enqueue(draft).await?)
        })
    }),
    ("outboxRetry", |core, value| {
        Box::pin(outbox_action(core, value, false))
    }),
    ("outboxCancel", |core, value| {
        Box::pin(outbox_action(core, value, true))
    }),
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
    ("storage_report", |core, _| {
        Box::pin(async move {
            json_value(core.storage_report().await.map_err(|error| match error {
                StorageReportError::NotAvailable(_) => BridgeError::new("not_available", error),
                StorageReportError::Failed(error) => error.into(),
            })?)
        })
    }),
    ("settings_update", |core, params| {
        Box::pin(settings_update(core, params))
    }),
    ("access_knock", |core, input| {
        Box::pin(access::knock(core, input))
    }),
    ("access_answer", |core, input| {
        Box::pin(access::answer(core, input))
    }),
    ("access_remove_joined_app", |core, input| {
        Box::pin(joined_app_action(core, input, false))
    }),
    ("access_leave_app", |core, input| {
        Box::pin(joined_app_action(core, input, true))
    }),
    ("access_check_app", |core, input| {
        Box::pin(check_app_access(core, input))
    }),
    ("consent_request", |core, input| {
        Box::pin(access::request(core, input))
    }),
    ("consent_grant", |core, input| {
        Box::pin(access::grant(core, input))
    }),
    ("consent_decline", |core, input| {
        Box::pin(access::decline(core, input))
    }),
    ("consent_revoke", |core, input| {
        Box::pin(access::revoke(core, input))
    }),
    ("app_set_activity", |core, input| {
        Box::pin(access::set_activity(core, input))
    }),
    ("app_get_activity", |core, input| {
        Box::pin(access::get_activity(core, input))
    }),
    ("app_set_status", |core, input| {
        Box::pin(access::set_status(core, input))
    }),
    ("registerApp", |core, params| {
        Box::pin(register_app(core, params))
    }),
    ("listApps", |core, _| {
        Box::pin(async move { app_result(core.apps().list().await, wire::Success::new) })
    }),
    ("updateApp", |core, params| {
        Box::pin(update_app(core, params))
    }),
    ("removeApp", |core, params| {
        Box::pin(remove_app(core, params))
    }),
    ("apps_set_relay_use", |core, params| {
        Box::pin(apps_set_relay_use(core, params))
    }),
    ("profileGet", |core, _| Box::pin(profile_get(core))),
    ("administeredResources", |core, params| {
        Box::pin(admin::list(core, params))
    }),
    ("linkedHostedApps", |core, params| {
        Box::pin(admin::linked_hosted_apps(core, params))
    }),
    (crate::protocol::kinds::admin::METHOD, |core, params| {
        Box::pin(admin::call(core, params))
    }),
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
        Box::pin(async move { read_link(&current_link(core, params)?) })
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
        Box::pin(change_device(core, params, DeviceOpKind::RemoveKey))
    }),
    ("eraseDevice", |core, _| {
        Box::pin(wipe_command(core, "eraseDevice"))
    }),
    ("destroyIdentity", |core, _| {
        Box::pin(wipe_command(core, "destroyIdentity"))
    }),
    ("wipeLocal", |core, _| {
        Box::pin(wipe_command(core, "wipeLocal"))
    }),
    ("restoreDevice", |core, params| {
        Box::pin(change_device(core, params, DeviceOpKind::RestoreKey))
    }),
    ("renameDevice", |core, params| {
        Box::pin(edit_device_appearance(core, params, true))
    }),
    ("editDeviceAppearance", |core, params| {
        Box::pin(edit_device_appearance(core, params, false))
    }),
    ("chat_threads", |core, _| Box::pin(chat::threads(core))),
    ("chat_messages", |core, params| {
        Box::pin(chat::messages(core, params))
    }),
    ("chat_mark_read", |core, params| {
        Box::pin(chat::mark_read(core, params))
    }),
    ("chat_mute", |core, params| {
        Box::pin(chat::mute(core, params))
    }),
    ("chat_open", |core, params| {
        Box::pin(chat::open(core, params))
    }),
    ("chat_send", |core, params| {
        Box::pin(chat::send(core, params))
    }),
    ("chat_react", |core, params| {
        Box::pin(chat::react(core, params))
    }),
    ("chat_edit", |core, params| {
        Box::pin(chat::edit(core, params))
    }),
    ("chat_remove", |core, params| {
        Box::pin(chat::remove(core, params))
    }),
    ("chat_hide", |core, params| {
        Box::pin(chat::hide(core, params))
    }),
    ("chat_clear", |core, params| {
        Box::pin(chat::clear(core, params))
    }),
    ("app_send", |core, params| {
        Box::pin(app_data::send(core, params))
    }),
    ("app_subscribe", |core, params| {
        Box::pin(app_data::subscribe(core, params, true))
    }),
    ("app_unsubscribe", |core, params| {
        Box::pin(app_data::subscribe(core, params, false))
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
    /// with code `restore_refused`: why the backup file restore wrote nothing.
    #[cfg(feature = "backup")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refusal: Option<super::RestoreRefusal>,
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
            #[cfg(feature = "backup")]
            refusal: None,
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
            PeerError::Outbox(error) => error.code(),
            PeerError::Refused(_) | PeerError::Invalid(_) => "refused",
            PeerError::Social(SocialError::Store(_)) => "failed",
            PeerError::Social(_) => "refused",
            PeerError::DeviceChange(reason) => match reason {
                DeviceChangeRefusal::NotActive => "not_active",
                DeviceChangeRefusal::WouldLeaveNoDevices => "would_leave_no_devices",
                DeviceChangeRefusal::Refused => "refused",
            },
            // a statement this peer refused to sign.
            PeerError::Device(DeviceOpError::Malformed(_)) => "refused",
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
    inbox_undo: notifications::UndoTokens,
    local_apps: access::LocalApps,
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
    ("bootstrap_connect_existing", |bootstrap, input| {
        Box::pin(async move {
            #[derive(Deserialize)]
            struct Connect {
                #[serde(default)]
                draft: crate::peer::ProfilePatch,
            }
            bootstrap
                .connect_existing_with_profile(params::<Connect>(input)?.draft)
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
    #[cfg(feature = "backup")]
    ("bootstrap_find_backup_copy", |bootstrap, input| {
        Box::pin(async move {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Input {
                code: String,
            }
            let Input { code } = params(input)?;
            json_value(wire::backup::BridgeBackupCopyFound::from(
                bootstrap
                    .find_backup_copy(&code)
                    .await
                    .map_err(backup::backup_error)?,
            ))
        })
    }),
    #[cfg(feature = "backup")]
    ("bootstrap_preview_restore", |bootstrap, input| {
        Box::pin(async move {
            let (bytes, code) = backup::FileInput::parse(input)?;
            json_value(
                bootstrap
                    .preview_restore(&bytes, &code)
                    .await
                    .map_err(bootstrap_error)?,
            )
        })
    }),
    #[cfg(feature = "backup")]
    ("bootstrap_restore_file", |bootstrap, input| {
        Box::pin(async move {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Restore {
                file: String,
                code: String,
                #[serde(default)]
                choices: super::bootstrap::RestoreChoices,
            }
            let Restore {
                file,
                code,
                choices,
            } = params(input)?;
            let bytes = backup::file_bytes(&file)?;
            json_value(
                bootstrap
                    .restore_file(&bytes, &code, choices)
                    .await
                    .map_err(bootstrap_error)?,
            )
        })
    }),
];

fn bootstrap_error(error: BootstrapError) -> BridgeError {
    let mut reply = BridgeError::new(error.code(), &error);
    match error {
        BootstrapError::InvalidProfile { field, error } => {
            reply.field = Some(field);
            reply.message = error;
        }
        #[cfg(feature = "backup")]
        BootstrapError::RestoreRefused { refusal, .. } => reply.refusal = Some(refusal),
        _ => {}
    }
    reply
}

fn bootstrap_state(bootstrap: &Bootstrap) -> Result<Value, BridgeError> {
    json_value(wire::backup::BridgeBootstrapState::new(
        bootstrap.state(),
        bootstrap.can_connect(),
        bootstrap.can_restore(),
    ))
}

impl PeerBridge {
    pub fn new(core: PeerCore) -> Self {
        Self {
            target: Target::Peer(core),
            inbox_undo: Default::default(),
            local_apps: Default::default(),
        }
    }

    pub fn from_bootstrap(bootstrap: Bootstrap) -> Self {
        Self {
            target: Target::Bootstrap(bootstrap),
            inbox_undo: Default::default(),
            local_apps: Default::default(),
        }
    }

    /// installs a trusted local app handler for this bootstrap peer instance, not a join or
    /// administration grant. the handler and its service are dropped on shutdown.
    pub fn attach_local_app<F, Fut>(&self, app: &'static str, peer: &Arc<PeerCore>, call: F)
    where
        F: Fn(Value) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Value, String>> + Send + 'static,
    {
        self.local_apps.attach(app, peer, call);
    }

    /// forwards peer events; bootstrap targets follow the active peer on the current Tokio runtime.
    pub fn subscribe_events(
        &self,
        emit: impl Fn(Value) + Send + Sync + 'static,
    ) -> Result<Cancel, BridgeError> {
        let hook = std::sync::Arc::new(move |event| emit(json!(event)));
        match &self.target {
            Target::Peer(core) => Ok(core.subscribe_events(hook)),
            Target::Bootstrap(bootstrap) => notifications::follow_bootstrap(bootstrap, hook),
        }
    }

    /// forwards item events from the active peer. attach again if bootstrap replaces that peer.
    pub fn subscribe_outbox(
        &self,
        emit: impl Fn(Value) + Send + Sync + 'static,
    ) -> Result<Cancel, BridgeError> {
        let hook = std::sync::Arc::new(move |event| emit(json!(event)));
        match &self.target {
            Target::Peer(core) => Ok(core.outbox().subscribe(hook)),
            Target::Bootstrap(bootstrap) => match bootstrap.state() {
                BootstrapState::Ready { peer } => Ok(peer.outbox().subscribe(hook)),
                _ => Err(BridgeError::new("not_ready", "no peer is ready")),
            },
        }
    }

    /// closes the active peer and its transport.
    pub async fn shutdown(&self) -> Result<(), BridgeError> {
        self.local_apps.clear();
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
            Target::Peer(core) => self.call_peer(core, method, params).await,
            Target::Bootstrap(bootstrap) => {
                if let Some((_, run)) = BOOTSTRAP_METHODS.iter().find(|(name, _)| *name == method) {
                    return run(bootstrap, params).await;
                }
                match bootstrap.state() {
                    BootstrapState::Ready { peer } => self.call_peer(&peer, method, params).await,
                    _ if METHODS.iter().any(|(name, _)| *name == method)
                        || notifications::UndoTokens::handles(method) =>
                    {
                        Err(BridgeError::new("not_ready", "no peer is ready"))
                    }
                    _ => Err(unknown_method(method)),
                }
            }
        }
    }

    async fn call_peer(
        &self,
        core: &PeerCore,
        method: &str,
        params: Value,
    ) -> Result<Value, BridgeError> {
        match method {
            "snapshot" => snapshot(core, Some(&self.local_apps)).await,
            "local_app_call" => self.local_apps.call(core, params).await,
            "inbox_dismiss_all" => self.inbox_undo.dismiss_all(core, params).await,
            "inbox_undo" => self.inbox_undo.undo(core, params).await,
            _ => call(core, method, params).await,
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

    pub async fn ignore_request(&self, request_id: &str) -> Result<Value, BridgeError> {
        self.respond_request(request_id, "ignore").await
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

#[derive(Deserialize)]
struct JoinedAppParams {
    authority: PeerKey,
    app: String,
}

async fn joined_app_action(
    core: &PeerCore,
    input: Value,
    leave: bool,
) -> Result<Value, BridgeError> {
    let JoinedAppParams { authority, app } = params(input)?;
    if leave {
        core.leave_app(&authority, &app).await?;
    } else {
        core.remove_joined_app(&authority, &app).await?;
    }
    Ok(json!({ "ok": true }))
}

async fn check_app_access(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    let JoinedAppParams { authority, app } = params(input)?;
    json_value(core.check_app_access(&authority, &app).await?)
}

fn person(text: &str) -> Result<PeerKey, BridgeError> {
    PeerKey::parse(text).map_err(|_| BridgeError::new("refused", "invalid peer key"))
}

fn done(result: Result<(), PeerError>) -> Result<Value, BridgeError> {
    result.map(|()| Value::Null).map_err(BridgeError::from)
}

async fn snapshot(
    core: &PeerCore,
    local_apps: Option<&access::LocalApps>,
) -> Result<Value, BridgeError> {
    let snapshot = core.snapshot().await?;
    let knocks_in = admin::snapshot_knocks(core, &snapshot.knocks_in).await?;
    let social = snapshot.social;
    let mut online: Vec<_> = snapshot.online.into_iter().collect();
    online.sort_by_key(|key| key.canonical_text().ok());
    let device_snapshot = core.bridge_device_snapshot().await?;
    let local_app_hosts = local_apps
        .filter(|_| {
            device_snapshot
                .as_ref()
                .is_some_and(|device| device.current_is_active())
        })
        .map_or_else(Vec::new, |apps| apps.hosts(core));
    let mut grants: Vec<_> = social
        .app_grants
        .into_iter()
        .filter(|row| row.body.app != super::PEER_CORE_APP && !row.envelope.is_deleted())
        .collect();
    grants.sort_unstable_by(|a, b| {
        (std::cmp::Reverse(a.envelope.updated_at), &a.envelope.id)
            .cmp(&(std::cmp::Reverse(b.envelope.updated_at), &b.envelope.id))
    });
    grants.truncate(256);
    json_value(snapshot_wire::BridgeSnapshot {
        key: social.local_peer,
        device_key: snapshot.device_key,
        connection: snapshot.connection,
        name: snapshot.name,
        edges: snapshot_wire::SocialRecords(social.edges),
        pending_requests: snapshot_wire::SocialRecords(social.pending_requests),
        outbound_requests: snapshot_wire::SocialRecords(social.outbound_requests),
        mutual_friends: snapshot.mutual_friends,
        online,
        audience: snapshot.audience,
        reachability: snapshot.reachability,
        settings: snapshot.settings,
        access: wire::BridgeAccess {
            knocks_in,
            knocks_out: snapshot.knocks_out.iter().map(Into::into).collect(),
            consent: snapshot.consent.into_iter().map(Into::into).collect(),
            app_grants: grants,
            joined_apps: snapshot.joined_apps,
        },
        local_app_hosts: (!local_app_hosts.is_empty()).then_some(local_app_hosts),
        limits: snapshot.limits.effective,
        outbox: snapshot.outbox,
        inbox: snapshot.inbox,
        shares: snapshot.shares,
        findings: snapshot.findings,
        groups: snapshot.groups,
        chat: snapshot
            .chat
            .threads
            .into_iter()
            .map(wire::chat::BridgeChatThread::from)
            .collect(),
        seal_status: snapshot.chat.seal_status,
        sealed: snapshot.chat.sealed,
        group_avatars: snapshot.group_avatars,
        app_visibility: true,
        reactions: snapshot.chat.seal_status != super::SealStatus::Unavailable,
        device_ops: core.devices_configured(),
        device_link: core.devices_configured(),
        wipe: core.wipe_configured(),
        devices: device_snapshot,
        registered_apps: snapshot
            .registered_apps
            .iter()
            .map(wire::BridgeRegisteredApp::from)
            .collect(),
        profile: snapshot.profile,
        avatars: snapshot_wire::PeerMap(snapshot.avatars),
        friend_profile_ext: snapshot_wire::FriendProfileExt(snapshot.friend_profile_ext),
        friend_hosted_apps: (!snapshot.friend_hosted_apps.is_empty())
            .then_some(snapshot_wire::PeerMap(snapshot.friend_hosted_apps)),
        friend_status: snapshot_wire::PeerMap(snapshot.friend_status),
        version_notices: snapshot_wire::PeerMap(snapshot.version_notices),
    })
}

async fn change_device(
    core: &PeerCore,
    value: Value,
    kind: DeviceOpKind,
) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    struct Device {
        key: String,
    }
    if !core.devices_configured() {
        return Err(BridgeError::not_implemented("deviceOps"));
    }
    let Device { key } = params(value)?;
    let key = person(&key)?;
    done(match kind {
        DeviceOpKind::RestoreKey => core.restore_device(&key).await,
        _ => core.remove_device(&key).await,
    })
}

async fn edit_device_appearance(
    core: &PeerCore,
    value: Value,
    rename: bool,
) -> Result<Value, BridgeError> {
    if !core.devices_configured() {
        return Err(BridgeError::not_implemented("deviceOps"));
    }
    if rename {
        #[derive(Deserialize)]
        struct Rename {
            key: String,
            label: String,
        }
        let Rename { key, label } = params(value)?;
        return done(core.rename_device(&person(&key)?, &label).await);
    }
    #[derive(Deserialize)]
    struct Edit {
        key: String,
        appearance: super::DeviceAppearance,
    }
    let Edit { key, appearance } = params(value)?;
    done(
        core.edit_device_appearance(&person(&key)?, appearance)
            .await,
    )
}

/// the report only; progress stays in process.
async fn wipe_command(core: &PeerCore, action: &str) -> Result<Value, BridgeError> {
    if !core.devices_configured() {
        return Err(BridgeError::not_implemented("deviceOps"));
    }
    if !core.wipe_configured() {
        return Err(BridgeError::not_implemented("wipe"));
    }
    json_value(match action {
        "eraseDevice" => core.erase_device(None).await?,
        "destroyIdentity" => core.destroy_identity(None).await?,
        "wipeLocal" => core.wipe_local().await?,
        _ => unreachable!(),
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
    read_link(&link)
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

fn read_link(link: &PeerDeviceLink) -> Result<Value, BridgeError> {
    let state = link.state();
    let words = link_words(&state);
    json_value(wire::snapshot::BridgeDeviceLink::new(
        link.id(),
        state,
        words,
    ))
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
    done(match action {
        Action::Accept => core.accept_request(&from, &id).await,
        Action::Decline => core.decline_request(&from, &id).await,
        Action::Block => core.block(&from).await,
        Action::Ignore => core.ignore_request(&from, &id).await,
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
        Action::Remove => core.remove_friend(&peer, value != Some("keep-chat")).await,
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

fn app_result<T, S: Serialize>(
    result: Result<T, AppError>,
    success: impl FnOnce(T) -> S,
) -> Result<Value, BridgeError> {
    match result {
        Ok(value) => json_value(success(value)),
        Err(error) => json_value(wire::Failure::new(error)),
    }
}

fn app_done(result: Result<(), AppError>) -> Result<Value, BridgeError> {
    app_result(result, |()| json!({ "ok": true }))
}

async fn register_app(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    struct Params {
        app: AppRegistration,
    }
    let Params { app } = params(value)?;
    app_done(core.apps().register(app).await)
}

async fn update_app(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    struct Params {
        id: String,
        patch: AppPatch,
    }
    let Params { id, patch } = params(value)?;
    app_done(core.apps().update(id, patch).await)
}

async fn remove_app(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    struct Params {
        id: String,
    }
    let Params { id } = params(value)?;
    app_done(core.apps().remove(id).await)
}

async fn apps_set_relay_use(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Params {
        app: String,
        #[serde(rename = "use")]
        relay_use: RelayUse,
    }
    let Params { app, relay_use } = params(value)?;
    app_done(core.apps().set_relay_use(&app, relay_use).await)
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
    core.invite_to_group_with_delivery(&group_id, person(&friend)?)
        .await
        .map_err(group_error)
        .and_then(|result| {
            if result.queued {
                json_value(wire::snapshot::BridgeQueuedInvite::new(result.id))
            } else {
                Ok(Value::String(result.id))
            }
        })
}

fn json_value(value: impl Serialize) -> Result<Value, BridgeError> {
    serde_json::to_value(value).map_err(|error| BridgeError::new("failed", error))
}

async fn outbox_action(core: &PeerCore, value: Value, cancel: bool) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    struct Params {
        id: String,
    }
    let Params { id } = params(value)?;
    let item = if cancel {
        core.outbox().cancel(&id).await?
    } else {
        core.outbox().retry(&id).await?
    };
    json_value(item)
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
