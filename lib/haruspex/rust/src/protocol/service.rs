//! `FriendzService` - the presence/heartbeat/dispatch engine.
//!
//! built around a transport-agnostic design: `FriendzService` only tracks
//! presence (who's online, when they
//! were last seen) and local identity/profile data, and [`dispatch`] is a
//! plain function that takes a caller identity and a parsed message and
//! returns what (if anything) to send back. it has zero knowledge of iroh,
//! streams, or connections - a transport (the `iroh` feature's
//! `FriendzProtocolHandler`, or a hypothetical http/
//! websocket binding) is a thin shell around `dispatch` that does nothing
//! but framing + identity extraction, per the design tenet.
//!
//! # what dispatch does and does not decide
//!
//! `dispatch` only auto-replies to messages it can answer from the local
//! presence/profile state it already holds: `profile-request` (if a local
//! profile is configured), `hello` (if local capabilities are configured),
//! and `heartbeat` (echoes back on a peer's first-seen transition, exactly
//! like skein's handler). every other message - friend requests, knocks,
//! acl changes, gossip digests, blob seeks, identity updates, errors, and
//! app extensions - carries real business logic that depends on stores
//! (`FriendStore`, `KnockStore`, `GrantStore`, ...) this service does not
//! hold a handle to by design (per the acl module's own separation of
//! evaluation from storage). those messages are surfaced as
//! [`FriendzEvent::MessageReceived`] for app-level code (holding the
//! relevant stores) to act on. unsupported inputs are instead surfaced as
//! [`FriendzEvent::Unsupported`].
//!
//! # presence tracks the caller, not the message body
//!
//! `dispatch` keys presence bookkeeping off `caller.node_id` - the identity
//! a transport already verified (e.g. iroh's `remote_id()`) - never off a
//! message's own embedded `nodeId` field, which a peer could set to
//! anything. a heartbeat claiming to be from a different node than the one
//! actually holding the connection is not trusted.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use tokio::sync::{mpsc, Mutex, RwLock};
use tokio::time::Instant;

use crate::acl::caller::Caller;

use super::features::{negotiate, Agreed};
use super::messages::{
    Capabilities, CoreMessage, FriendzMessage, UnsupportedMessage, UnsupportedReason,
    HEARTBEAT_TIMEOUT_MS,
};
use crate::version::AgentInfo;

mod registered;
pub use registered::{
    serve_registered_stream, DynamicRegisteredKind, RegisteredDispatchError, RegisteredHandler,
    RegisteredHandlerError, RegisteredRoute, RegisteredRouter,
};

// ---------------------------------------------------------------------------
// local profile
// ---------------------------------------------------------------------------

/// the local peer's own profile data, used to answer `profile-request`.
/// mirrors `profile-response`'s fields (minus `v`).
#[derive(Debug, Clone, Default)]
#[non_exhaustive]
pub struct LocalProfile {
    pub username: String,
    pub bio: String,
    pub avatar_data_url: String,
    pub accent_color: Option<i64>,
    pub profile_doc_id: Option<String>,
    pub profile_updated_at: Option<String>,
    /// self-declared: true if this peer is a reliquary hub node.
    pub is_hub: Option<bool>,
}

impl LocalProfile {
    pub fn new(
        username: impl Into<String>,
        bio: impl Into<String>,
        avatar_data_url: impl Into<String>,
    ) -> Self {
        Self {
            username: username.into(),
            bio: bio.into(),
            avatar_data_url: avatar_data_url.into(),
            ..Self::default()
        }
    }
}

// ---------------------------------------------------------------------------
// events
// ---------------------------------------------------------------------------

/// events emitted by [`dispatch`] for app-level code to process. carries
/// zero iroh types - `node_id`/`message` are plain data, matching skein's
/// original `FriendzEvent` (which was already transport-agnostic; only the
/// `ProtocolHandler` impl around it was iroh-coupled).
#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
pub enum FriendzEvent {
    /// a peer sent its first heartbeat (or `hello`) - it's now online.
    PeerOnline { node_id: String, username: String },
    /// a peer timed out or sent an offline announcement.
    PeerOffline { node_id: String },
    /// any message was received from a peer (including ones `dispatch`
    /// already auto-replied to) - the single hook app-level code uses to
    /// react to friend requests, knocks, acl changes, gossip digests, blob
    /// seeks, identity updates, and app extensions.
    MessageReceived {
        from_node_id: String,
        message: Box<FriendzMessage>,
    },
    /// opt-in raw digest, validated and filtered using the normal codec.
    GossipDigestRaw {
        from_node_id: String,
        sidecar: super::codec::GossipDigestSidecar,
    },
    /// transport facts for one digest, not proof of any relayed origin.
    /// the host must authenticate the caller, resolve its peer key, and
    /// verify origin and authorization separately.
    GossipDigestStream {
        from_node_id: String,
        agreed: Option<Agreed>,
        /// the valid agent in the peer's hello on this stream, if any.
        agent: Option<AgentInfo>,
        payload_bytes: usize,
        sidecar: super::codec::GossipDigestSidecar,
    },
    Unsupported {
        from_node_id: String,
        message_type: String,
        reason: UnsupportedReason,
    },
}

// ---------------------------------------------------------------------------
// the response a dispatch call produces
// ---------------------------------------------------------------------------

/// what [`dispatch`] wants the transport to do after handling one inbound
/// message.
#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
// boxing a variant changes the public enum; listed for a later api change.
#[allow(clippy::large_enum_variant)]
pub enum FriendzResponse {
    /// nothing to send back over this connection.
    None,
    /// send exactly one message back to the caller.
    Message(FriendzMessage),
}

// ---------------------------------------------------------------------------
// FriendzService
// ---------------------------------------------------------------------------

struct PresenceState {
    last_seen: HashMap<String, Instant>,
}

/// the transport-agnostic presence/heartbeat/dispatch engine. clone is
/// cheap conceptually, but this type is normally shared behind an `Arc` (see
/// the `iroh` feature's `FriendzProtocolHandler`, which wraps
/// `Arc<FriendzService>`).
pub struct FriendzService {
    local_node_id: String,
    local_username: RwLock<String>,
    local_profile: RwLock<Option<LocalProfile>>,
    local_capabilities: RwLock<Option<Capabilities>>,
    presence: Mutex<PresenceState>,
    unsupported_total: AtomicUsize,
    unsupported_seen: Mutex<HashSet<(String, String)>>,
    peer_features: Mutex<HashMap<String, Agreed>>,
    peer_agents: Mutex<HashMap<String, AgentInfo>>,
    gossip_sidecar_enabled: AtomicBool,
    gossip_stream_context_enabled: AtomicBool,
    events: mpsc::UnboundedSender<FriendzEvent>,
}

impl std::fmt::Debug for FriendzService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FriendzService")
            .field("local_node_id", &self.local_node_id)
            .finish_non_exhaustive()
    }
}

impl FriendzService {
    /// create a new service. returns the service and a receiver for events
    /// dispatch emits (peer online/offline, every received message).
    pub fn new(
        local_node_id: impl Into<String>,
        local_username: impl Into<String>,
    ) -> (Self, mpsc::UnboundedReceiver<FriendzEvent>) {
        let (events, event_rx) = mpsc::unbounded_channel();
        let service = Self {
            local_node_id: local_node_id.into(),
            local_username: RwLock::new(local_username.into()),
            local_profile: RwLock::new(None),
            local_capabilities: RwLock::new(None),
            presence: Mutex::new(PresenceState {
                last_seen: HashMap::new(),
            }),
            unsupported_total: AtomicUsize::new(0),
            unsupported_seen: Mutex::new(HashSet::new()),
            peer_features: Mutex::new(HashMap::new()),
            peer_agents: Mutex::new(HashMap::new()),
            gossip_sidecar_enabled: AtomicBool::new(false),
            gossip_stream_context_enabled: AtomicBool::new(false),
            events,
        };
        (service, event_rx)
    }

    pub fn local_node_id(&self) -> &str {
        &self.local_node_id
    }

    pub fn unsupported_count(&self) -> usize {
        self.unsupported_total.load(Ordering::Relaxed)
    }

    /// opt in to validated raw digest events on framed transports.
    pub fn set_gossip_sidecar_enabled(&self, enabled: bool) {
        self.gossip_sidecar_enabled
            .store(enabled, Ordering::Relaxed);
    }

    /// opt in to per-stream digest facts; `agreed` is absent without a
    /// completed handshake on that stream and is only a handshake snapshot.
    pub fn set_gossip_stream_context_enabled(&self, enabled: bool) {
        self.gossip_stream_context_enabled
            .store(enabled, Ordering::Relaxed);
    }

    pub async fn agreed_features(&self, node_id: &str) -> Option<Agreed> {
        self.peer_features.lock().await.get(node_id).cloned()
    }

    /// the agent the peer reported in its last `hello` or `hello-ok`, if it sent a valid one.
    /// self-reported: for user experience and policy, never for authorization.
    pub async fn peer_agent(&self, node_id: &str) -> Option<AgentInfo> {
        self.peer_agents.lock().await.get(node_id).cloned()
    }

    pub async fn set_local_username(&self, username: impl Into<String>) {
        *self.local_username.write().await = username.into();
    }

    /// configure the local profile `dispatch` uses to answer
    /// `profile-request`. leave unset (the default) to answer no
    /// `profile-request` at all (`FriendzResponse::None`).
    pub async fn set_local_profile(&self, profile: LocalProfile) {
        *self.local_profile.write().await = Some(profile);
    }

    /// configure the local capabilities `dispatch` uses to answer `hello`.
    /// leave unset (the default) to answer no `hello` at all.
    pub async fn set_local_capabilities(&self, capabilities: Capabilities) {
        *self.local_capabilities.write().await = Some(capabilities);
    }

    /// check if a peer is considered online (heartbeat within the timeout
    /// window).
    pub async fn is_online(&self, node_id: &str) -> bool {
        let state = self.presence.lock().await;
        state
            .last_seen
            .get(node_id)
            .map(|t| t.elapsed().as_millis() < HEARTBEAT_TIMEOUT_MS as u128)
            .unwrap_or(false)
    }

    /// every peer node id currently considered online.
    pub async fn online_peers(&self) -> Vec<String> {
        let state = self.presence.lock().await;
        state
            .last_seen
            .iter()
            .filter(|(_, t)| t.elapsed().as_millis() < HEARTBEAT_TIMEOUT_MS as u128)
            .map(|(id, _)| id.clone())
            .collect()
    }

    /// remove every peer that has timed out and emit `PeerOffline` for each.
    /// a transport's heartbeat loop calls this periodically (see the `iroh`
    /// feature's `run_heartbeat_loop`) since actually detecting a timeout
    /// (as opposed to reacting to one already recorded) requires a clock
    /// tick, which is the transport loop's job, not dispatch's.
    pub async fn sweep_timeouts(&self) -> Vec<String> {
        let timeout = std::time::Duration::from_millis(HEARTBEAT_TIMEOUT_MS);
        let mut state = self.presence.lock().await;
        let timed_out: Vec<String> = state
            .last_seen
            .iter()
            .filter(|(_, t)| t.elapsed() >= timeout)
            .map(|(id, _)| id.clone())
            .collect();
        for id in &timed_out {
            state.last_seen.remove(id);
            self.peer_features.lock().await.remove(id);
            self.peer_agents.lock().await.remove(id);
            let _ = self.events.send(FriendzEvent::PeerOffline {
                node_id: id.clone(),
            });
        }
        timed_out
    }

    /// build a heartbeat message announcing the local node, for a
    /// transport's heartbeat loop to send.
    pub async fn build_heartbeat(&self) -> FriendzMessage {
        FriendzMessage::Core(CoreMessage::Heartbeat {
            v: 1,
            node_id: self.local_node_id.clone(),
            username: self.local_username.read().await.clone(),
            app_payload: None,
        })
    }

    /// the transport-agnostic dispatch entry point.
    pub async fn dispatch(&self, caller: &Caller, msg: FriendzMessage) -> FriendzResponse {
        dispatch(self, caller, msg).await
    }
}

// ---------------------------------------------------------------------------
// dispatch - the transport-agnostic core
// ---------------------------------------------------------------------------

/// given a caller identity and a parsed message, update presence state as
/// needed and return what (if anything) to send back. zero iroh types in
/// this signature - a transport shell (the `iroh` feature's
/// `FriendzProtocolHandler::accept`, or any future http/websocket binding)
/// does nothing but: extract the caller's identity, read a framed message
/// via `crate::protocol::codec`, call this function, write the response
/// back via the codec.
pub async fn dispatch(
    service: &FriendzService,
    caller: &Caller,
    msg: FriendzMessage,
) -> FriendzResponse {
    if let FriendzMessage::Unsupported(unsupported) = &msg {
        return handle_unsupported(service, caller, unsupported, unsupported.is_request()).await;
    }
    match &msg {
        FriendzMessage::Core(CoreMessage::Hello { capabilities, .. })
        | FriendzMessage::Core(CoreMessage::HelloOk { capabilities, .. }) => {
            let local = service.local_capabilities.read().await;
            let agreed = negotiate(
                local.as_ref().map(|caps| &caps.features),
                Some(&capabilities.features),
            );
            service
                .peer_features
                .lock()
                .await
                .insert(caller.node_id.clone(), agreed);
            let mut agents = service.peer_agents.lock().await;
            match &capabilities.agent {
                Some(agent) => agents.insert(caller.node_id.clone(), agent.clone()),
                None => agents.remove(&caller.node_id),
            };
        }
        _ => {}
    }
    let response = match &msg {
        FriendzMessage::Core(CoreMessage::ProfileRequest { .. }) => {
            handle_profile_request(service).await
        }

        FriendzMessage::Core(CoreMessage::Hello { .. }) => handle_hello(service, caller).await,
        FriendzMessage::Core(CoreMessage::Heartbeat { .. }) => {
            handle_heartbeat(service, caller).await
        }
        FriendzMessage::Core(CoreMessage::OfflineAnnouncement { .. }) => {
            handle_offline_announcement(service, caller).await
        }
        // every other message is real business logic (friend accept/reject
        // decisions, knock accept/deny, acl changes, gossip merges, blob
        // fetches, identity updates, protocol errors, app extensions) that
        // depends on stores this service does not hold - see the module
        // doc comment. `MessageReceived` (emitted unconditionally below)
        // is how app-level code learns about them.
        _ => FriendzResponse::None,
    };

    let _ = service.events.send(FriendzEvent::MessageReceived {
        from_node_id: caller.node_id.clone(),
        message: Box::new(msg),
    });

    response
}

async fn handle_unsupported(
    service: &FriendzService,
    caller: &Caller,
    unsupported: &UnsupportedMessage,
    is_request: bool,
) -> FriendzResponse {
    service.unsupported_total.fetch_add(1, Ordering::Relaxed);
    {
        let mut seen = service.unsupported_seen.lock().await;
        let key = (caller.node_id.clone(), unsupported.message_type.clone());
        if seen.len() < 1024 && seen.insert(key) {
            tracing::warn!(
                peer = %caller.node_id,
                message_type = %unsupported.message_type,
                reason = unsupported.reason.as_str(),
                "unsupported friendz message"
            );
        }
    }
    let _ = service.events.send(FriendzEvent::Unsupported {
        from_node_id: caller.node_id.clone(),
        message_type: unsupported.message_type.clone(),
        reason: unsupported.reason.clone(),
    });
    if is_request {
        FriendzResponse::Message(FriendzMessage::Core(CoreMessage::Error {
            v: 1,
            code: "unsupported".to_string(),
            message: unsupported.reply_text(),
        }))
    } else {
        FriendzResponse::None
    }
}

async fn handle_profile_request(service: &FriendzService) -> FriendzResponse {
    let profile = service.local_profile.read().await;
    match profile.as_ref() {
        Some(p) => FriendzResponse::Message(FriendzMessage::Core(CoreMessage::ProfileResponse {
            v: 1,
            username: p.username.clone(),
            bio: p.bio.clone(),
            avatar_data_url: p.avatar_data_url.clone(),
            accent_color: p.accent_color,
            profile_doc_id: p.profile_doc_id.clone(),
            profile_updated_at: p.profile_updated_at.clone(),
            is_hub: p.is_hub,
            ext: None,
        })),
        None => FriendzResponse::None,
    }
}

async fn handle_hello(service: &FriendzService, caller: &Caller) -> FriendzResponse {
    mark_online_if_new(service, &caller.node_id, "").await;

    let capabilities = service.local_capabilities.read().await;
    match capabilities.as_ref() {
        Some(capabilities) => {
            FriendzResponse::Message(FriendzMessage::Core(CoreMessage::HelloOk {
                v: 1,
                node_id: service.local_node_id.clone(),
                username: Some(service.local_username.read().await.clone()),
                avatar_blob_id: None,
                capabilities: capabilities.clone(),
            }))
        }
        None => FriendzResponse::None,
    }
}

async fn handle_heartbeat(service: &FriendzService, caller: &Caller) -> FriendzResponse {
    let was_online = mark_online_if_new(service, &caller.node_id, "").await;
    if was_online {
        return FriendzResponse::None;
    }
    FriendzResponse::Message(service.build_heartbeat().await)
}

async fn handle_offline_announcement(service: &FriendzService, caller: &Caller) -> FriendzResponse {
    let mut state = service.presence.lock().await;
    service.peer_features.lock().await.remove(&caller.node_id);
    service.peer_agents.lock().await.remove(&caller.node_id);
    if state.last_seen.remove(&caller.node_id).is_some() {
        drop(state);
        let _ = service.events.send(FriendzEvent::PeerOffline {
            node_id: caller.node_id.clone(),
        });
    }
    FriendzResponse::None
}

/// record a heartbeat/hello from `node_id`. returns `true` if the peer was
/// already online (so callers can skip the "just came online" side
/// effects), `false` (and emits `PeerOnline`) on a first-seen transition.
async fn mark_online_if_new(service: &FriendzService, node_id: &str, username: &str) -> bool {
    let was_online;
    {
        let mut state = service.presence.lock().await;
        let now = Instant::now();
        was_online = state
            .last_seen
            .get(node_id)
            .map(|t| now.duration_since(*t).as_millis() < HEARTBEAT_TIMEOUT_MS as u128)
            .unwrap_or(false);
        state.last_seen.insert(node_id.to_string(), now);
    }
    if !was_online {
        let _ = service.events.send(FriendzEvent::PeerOnline {
            node_id: node_id.to_string(),
            username: username.to_string(),
        });
    }
    was_online
}

#[cfg(test)]
#[path = "service/tests.rs"]
mod tests;

#[cfg(test)]
#[path = "service/gossip_tests.rs"]
mod gossip_tests;
