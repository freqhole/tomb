//! the [`FriendzService`] constructor, local identity and profile setters,
//! and presence queries.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use tokio::sync::{mpsc, Mutex, RwLock};

use crate::acl::caller::Caller;
use crate::protocol::features::Agreed;
use crate::protocol::messages::{Capabilities, CoreMessage, FriendzMessage, HEARTBEAT_TIMEOUT_MS};
use crate::version::AgentInfo;

use super::{dispatch, FriendzEvent, FriendzResponse, FriendzService, LocalProfile, PresenceState};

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
