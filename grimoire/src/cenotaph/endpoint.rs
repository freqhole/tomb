//! iroh accept-loop for the `freqhole-player/1` ALPN: pairing handshake,
//! presence, subscribe, and the control-command stream framing that
//! hands each authorized line off to a consumer-supplied dispatch
//! channel.
//!
//! deliberately consumer-agnostic: this module never touches an actual
//! playback backend (libmpv, mpv, tauri events, ...) - it only knows how
//! to authenticate/authorize a peer (via `crate::users`)
//! and frame the wire protocol. an authorized `PlayerCommand` is handed
//! to whichever consumer owns the other end of `PairingDispatchTx`
//! (rathole's own libmpv/mpv dispatch, or charnel's tauri-event dispatch),
//! which replies with a `CommandAck` via the paired oneshot channel.

use iroh::endpoint::Connection;
use iroh::protocol::{AcceptError, ProtocolHandler};
use iroh::PublicKey;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::{mpsc, oneshot};
use tracing::{debug, info, warn};

use super::state::{self, SharedPairingState};
use super::wire::{
    self, command_summary, CommandAck, CommandAckReason, ConnectedControllerInfo, PairRequest,
    PairResponse, PairResponseReason, PeerRole, PlayerCommand, PlayerStatus, PresenceAnnouncement,
    PresenceState,
};
use crate::federation::transport::FederationEndpoint;
use crate::radio::{RadioProtocol, RADIO_ALPN};

/// ALPN identifier for the `freqhole-player/1` pairing/control protocol.
pub const PLAYER_ALPN: &[u8] = b"freqhole-player/1";

// -------------------------------------------------------------------
// pairing dispatch request - the alpn handler's bridge onto a
// consumer's real (possibly `!Send`) playback state. a dedicated
// channel rather than a direct call, since the reply side needs a
// `tokio::sync::oneshot::Sender` and the consumer's own event loop may
// not be reachable synchronously from a spawned task.
// -------------------------------------------------------------------

pub struct PairingDispatchRequest {
    /// iroh node id of the peer that sent `command` - lets a consumer
    /// (e.g. charnel's accept bridge) mark that controller as currently
    /// connected, same as the wasm/browser accept path already does per
    /// stream (see `connectedControllers.ts`'s doc comment for why a
    /// dial-per-command transport still works fine with a grace period).
    pub peer_id: String,
    pub command: PlayerCommand,
    pub reply: oneshot::Sender<CommandAck>,
}

pub type PairingDispatchTx = mpsc::UnboundedSender<PairingDispatchRequest>;
pub type PairingDispatchRx = mpsc::UnboundedReceiver<PairingDispatchRequest>;

// -------------------------------------------------------------------
// runtime handle: bundles the shared state + dispatch channel, and
// lazily starts the actual iroh endpoint/router the first time it's
// needed rather than unconditionally on every launch.
// -------------------------------------------------------------------

#[derive(Clone)]
pub struct PairingRuntime {
    pub state: SharedPairingState,
    pub dispatch_tx: PairingDispatchTx,
    started: std::sync::Arc<std::sync::atomic::AtomicBool>,
    /// live `PlayerStatus` broadcast to every connected `subscribe`
    /// stream - a `watch` channel since subscribers only ever want the
    /// LATEST status, never a backlog. the consumer's own tick/event
    /// loop pushes a fresh status here via `broadcast_status`.
    status_tx: tokio::sync::watch::Sender<PlayerStatus>,
}

impl PairingRuntime {
    pub fn new(state: SharedPairingState, dispatch_tx: PairingDispatchTx) -> Self {
        let (status_tx, _) = tokio::sync::watch::channel(PlayerStatus::Stopped {
            common: wire::StatusCommon {
                queue: Vec::new(),
                auto_download_enabled: false,
                volume: 1.0,
                recently_played: Vec::new(),
                unresolved_items: Vec::new(),
            },
        });
        Self {
            state,
            dispatch_tx,
            started: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            status_tx,
        }
    }

    /// pushes `status` to every currently-subscribed controller - called
    /// on every tick/update from the consumer's own event loop so a
    /// paired controller's queue/now-playing/position view stays live
    /// instead of only updating on its own poll interval.
    pub fn broadcast_status(&self, status: PlayerStatus) {
        // `send` errors only when there are zero receivers (nothing
        // subscribed yet) - not a real failure, nothing to do about it.
        let _ = self.status_tx.send(status);
    }

    /// idempotent: spawns the `freqhole-player/1` endpoint/router on the
    /// first call, no-ops on later ones. safe to call from any entry
    /// point that can reach "pairing mode" (a cli flag, a settings
    /// toggle, ...). the caller's async runtime must be able to spawn a
    /// task that outlives this call (`tokio::spawn`, not
    /// `spawn_local` - unlike the original rathole-only implementation,
    /// this is consumer-agnostic and must not assume a `LocalSet`).
    pub fn ensure_started(&self) {
        if self.started.swap(true, std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        let state = self.state.clone();
        let dispatch_tx = self.dispatch_tx.clone();
        let status_tx = self.status_tx.clone();
        tokio::spawn(async move {
            match start_player_endpoint(state, dispatch_tx, status_tx).await {
                Ok(node_id) => info!(
                    target: "cenotaph",
                    node_id = %node_id,
                    "freqhole-player/1 endpoint started"
                ),
                Err(e) => {
                    warn!(target: "cenotaph", error = %e, "failed to start freqhole-player/1 endpoint")
                }
            }
        });
    }
}

/// build a native iroh endpoint (same construction grimoire's own p2p
/// serving uses) and register the `freqhole-player/1` alpn handler on
/// it, alongside `freqhole-radio/1` - this is the one P2P endpoint a
/// consumer like rathole has (see its own `run.rs` doc comment:
/// `start_router_with` already covers freqhole/1 + admin + events +
/// blobs, so this is the single place to also make such a consumer a
/// genuine radio broadcast host, not just a radio listener/client - see
/// docs/backlog-video.md's "rathole should be a radio host" bugfix for
/// why this was missing). returns this device's node id (for the
/// pairing qr) on success.
async fn start_player_endpoint(
    state: SharedPairingState,
    dispatch_tx: PairingDispatchTx,
    status_tx: tokio::sync::watch::Sender<PlayerStatus>,
) -> Result<String, String> {
    let mut endpoint = FederationEndpoint::new().await.map_err(|e| e.to_string())?;
    let node_id = endpoint.node_id().to_string();
    {
        let mut guard = state.lock().unwrap_or_else(|p| p.into_inner());
        guard.node_id = Some(node_id.clone());
    }
    // registers this endpoint (+ initializes the iroh-blobs downloader)
    // with grimoire's p2p_client global state - without this, a queued
    // item's own pull-from-peer call fails with "blobs downloader not
    // initialized" (see `p2p_client.rs`'s own doc comment).
    crate::federation::p2p_client::set_federation_endpoint(endpoint.endpoint());
    let handler = PlayerProtocol::new(state, dispatch_tx, status_tx);
    // if radio is already enabled in config, spin up the broadcaster
    // registry now; RADIO_ALPN itself is always attached below
    // regardless, so toggling radio on/off later never needs a router
    // rebuild/process restart (iroh's Router has no runtime add/remove
    // protocol API) - same precedent `start_federation_endpoint` and
    // charnel's `init_p2p_client` already follow.
    crate::radio::init_broadcaster_if_enabled().await;
    endpoint
        .start_router_with(|builder| {
            builder
                .accept(PLAYER_ALPN, handler)
                .accept(RADIO_ALPN, RadioProtocol::new())
        })
        .await
        .map_err(|e| e.to_string())?;
    // leak the endpoint deliberately: it must outlive this task for the
    // router to keep accepting connections, and there's no "stop pairing
    // mode" flow yet to hand a shutdown handle to.
    std::mem::forget(endpoint);
    Ok(node_id)
}

// -------------------------------------------------------------------
// the alpn protocol handler itself.
// -------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct PlayerProtocol {
    state: SharedPairingState,
    dispatch_tx: PairingDispatchTx,
    status_tx: tokio::sync::watch::Sender<PlayerStatus>,
}

impl PlayerProtocol {
    pub fn new(
        state: SharedPairingState,
        dispatch_tx: PairingDispatchTx,
        status_tx: tokio::sync::watch::Sender<PlayerStatus>,
    ) -> Self {
        Self {
            state,
            dispatch_tx,
            status_tx,
        }
    }
}

impl ProtocolHandler for PlayerProtocol {
    async fn accept(&self, conn: Connection) -> std::result::Result<(), AcceptError> {
        // charnel always attaches this handler regardless of config (see
        // p2p_commands.rs) and relies entirely on `player_pairing.enabled`
        // as its live per-connection on/off toggle - toggling it off/on in
        // settings takes effect on the very next connection, no app
        // restart/router rebuild needed.
        //
        // rathole is different: it only ever STARTS this endpoint at all
        // when `--player`/`/player`/`federation.enabled` says to (see
        // `PairingRuntime::ensure_started`'s callers) - `player_pairing.
        // enabled` there is JUST an additional autostart-on-launch trigger
        // (see its own doc comment), never meant to gate whether an
        // already-started endpoint accepts connections. checking ONLY
        // that flag here meant a rathole started via `--player` alone
        // (the common case, `player_pairing.enabled` still false/default)
        // silently rejected every single pairing dial with zero logging -
        // `player_session::is_active()` is the correct, broader "is this
        // process genuinely acting as a player right now" signal both
        // hosts already keep in sync with their own on/off toggle (rathole:
        // `--player`/focus==PlayerPairing; charnel: spume's own route-
        // mounted+accept-toggle state - see their respective `set_active`
        // call sites), so OR-ing it in here fixes rathole without changing
        // charnel's existing behavior.
        if !crate::config::get_config().player_pairing.enabled
            && !crate::player_session::is_active()
        {
            return Ok(());
        }
        let peer_id = conn.remote_id();
        info!(target: "cenotaph", peer = %peer_id, "accepted freqhole-player/1 connection");
        let state = self.state.clone();
        let dispatch_tx = self.dispatch_tx.clone();
        let status_tx = self.status_tx.clone();
        loop {
            match conn.accept_bi().await {
                Ok((send, recv)) => {
                    let state = state.clone();
                    let dispatch_tx = dispatch_tx.clone();
                    let status_tx = status_tx.clone();
                    tokio::spawn(async move {
                        if let Err(e) =
                            handle_stream(peer_id, send, recv, state, dispatch_tx, status_tx).await
                        {
                            warn!(target: "cenotaph", peer = %peer_id, error = %e, "stream error");
                        }
                    });
                }
                Err(e) => {
                    info!(target: "cenotaph", peer = %peer_id, error = %e, "connection closed");
                    break;
                }
            }
        }
        Ok(())
    }

    async fn shutdown(&self) {
        info!(target: "cenotaph", "shutting down");
    }
}

async fn write_line(send: &mut iroh::endpoint::SendStream, line: &str) -> Result<(), String> {
    let mut bytes = line.as_bytes().to_vec();
    bytes.push(b'\n');
    send.write_all(&bytes)
        .await
        .map_err(|e| format!("write failed: {e}"))
}

/// handle one bi-stream: pairing handshake, presence check, status
/// subscription, or a control-command loop.
async fn handle_stream(
    peer_node_id: PublicKey,
    mut send: iroh::endpoint::SendStream,
    recv: iroh::endpoint::RecvStream,
    state: SharedPairingState,
    dispatch_tx: PairingDispatchTx,
    status_tx: tokio::sync::watch::Sender<PlayerStatus>,
) -> Result<(), String> {
    let peer_id = peer_node_id.to_string();
    let mut reader = BufReader::new(recv);

    let mut line = String::new();
    let n = reader
        .read_line(&mut line)
        .await
        .map_err(|e| e.to_string())?;
    if n == 0 {
        return Ok(());
    }
    let first_line = line.trim_end().to_string();

    let Some(kind) = wire::peek_line_type(&first_line) else {
        warn!(target: "cenotaph", peer = %peer_id, line = %first_line, "received unparseable first line on stream, closing");
        return Ok(());
    };
    info!(target: "cenotaph", peer = %peer_id, kind = %kind, "handle_stream: dispatching on first-line kind");

    if kind == "pair_request" {
        handle_pair_request(&peer_id, &first_line, &state, &mut send).await?;
        // wait for the peer's clean close before tearing down our own
        // side (avoids racing the flush with an immediate teardown).
        let mut buf = String::new();
        let _ = reader.read_line(&mut buf).await;
        return Ok(());
    }

    // anything else requires already being trusted - a live grimoire
    // query every time (matches `federation::resolver::is_known_peer`'s
    // own "fresh query every connection, no cache" precedent).
    let user_resp = crate::users::lookup::get_user_by_node_id(&peer_id).await;
    debug!(
        target: "cenotaph",
        peer = %peer_id,
        kind = %kind,
        success = user_resp.success,
        user = ?user_resp.data.as_ref().map(|u| (&u.id, &u.username, &u.role)),
        "get_user_by_node_id"
    );
    let Some(user) = user_resp.data.filter(|_| user_resp.success) else {
        warn!(
            target: "cenotaph",
            peer = %peer_id,
            kind = %kind,
            "peer not found in grimoire's peer nodes - ignoring stream (needs to pair again?)"
        );
        return Ok(());
    };
    let Some(role) = wire::user_role_to_peer_role(user.role) else {
        warn!(target: "cenotaph", peer = %peer_id, kind = %kind, "blocked peer - ignoring stream");
        return Ok(());
    };
    let display_name = user.username.clone();

    if kind == "presence_query" {
        let access = {
            let mut guard = state.lock().unwrap_or_else(|p| p.into_inner());
            let session = wire::PlayerSession::ensure_active(guard.session.take());
            let access = session.access_status(&peer_id, role);
            guard.session = Some(session);
            access
        };
        debug!(target: "cenotaph", peer = %peer_id, role = ?role, access = ?access, "presence_query access");
        let msg = PresenceAnnouncement::for_caller(PresenceState::Active, access);
        write_line(&mut send, &serde_json::to_string(&msg).unwrap()).await?;
        return Ok(());
    }

    let connected_info = ConnectedControllerInfo {
        node_id: peer_id.clone(),
        display_name: display_name.clone(),
    };

    if kind == "subscribe" {
        // push-subscription session: read-only (no commands dispatched
        // on this stream) - registers presence, then pushes a
        // `PlayerStatusMessage` line every time the consumer broadcasts a
        // new one, for as long as the peer keeps the stream open.
        state::mark_connected(&state, connected_info);
        let mut status_rx = status_tx.subscribe();
        // send the current status immediately so a fresh subscriber
        // doesn't wait for the next update to see anything.
        let initial =
            serde_json::to_string(&wire::PlayerStatusMessage::new(status_rx.borrow().clone()))
                .unwrap();
        if let Err(e) = write_line(&mut send, &initial).await {
            warn!(target: "cenotaph", peer = %peer_id, error = %e, "subscribe stream: failed to write initial status, closing");
            state::mark_disconnected(&state, &peer_id);
            return Ok(());
        }
        info!(target: "cenotaph", peer = %peer_id, "subscribe stream: initial status sent, entering push loop");
        let mut buf = String::new();
        loop {
            tokio::select! {
                // detect the peer closing its end (or sending anything -
                // this stream is read-only from its point of view, any
                // read completing at all means either eof or a protocol
                // violation, both mean "stop pushing to this stream").
                _ = reader.read_line(&mut buf) => {
                    info!(target: "cenotaph", peer = %peer_id, "subscribe stream: peer read completed (eof/closed), stopping push loop");
                    break;
                }
                changed = status_rx.changed() => {
                    if changed.is_err() {
                        // sender side dropped (endpoint shutting down) -
                        // nothing more to push.
                        info!(target: "cenotaph", peer = %peer_id, "subscribe stream: status broadcaster dropped, stopping push loop");
                        break;
                    }
                    let msg = wire::PlayerStatusMessage::new(status_rx.borrow_and_update().clone());
                    if write_line(&mut send, &serde_json::to_string(&msg).unwrap()).await.is_err() {
                        info!(target: "cenotaph", peer = %peer_id, "subscribe stream: write_line failed, stopping push loop");
                        break;
                    }
                }
            }
        }
        state::mark_disconnected(&state, &peer_id);
        return Ok(());
    }

    // control command loop.
    state::mark_connected(&state, connected_info);
    let result = command_loop(
        &peer_id,
        role,
        first_line,
        &mut reader,
        &mut send,
        &state,
        &dispatch_tx,
    )
    .await;
    state::mark_disconnected(&state, &peer_id);
    result
}

/// hands the pairing policy to haruspex and only joins the ephemeral session
/// and maps the wire response in this endpoint.
async fn handle_pair_request(
    peer_id: &str,
    raw: &str,
    state: &SharedPairingState,
    send: &mut iroh::endpoint::SendStream,
) -> Result<(), String> {
    let req: PairRequest = match serde_json::from_str(raw) {
        Ok(r) => r,
        Err(e) => {
            warn!(
                target: "cenotaph",
                peer_id = %peer_id,
                error = %e,
                "pair_request: malformed json, rejecting as invalid_code"
            );
            let resp = PairResponse::err(PairResponseReason::InvalidCode);
            return write_line(send, &serde_json::to_string(&resp).unwrap()).await;
        }
    };

    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    let (_user, grants_role, spent_admin_bootstrap) =
        match crate::users::pairing::pair(peer_id, &req.code, &req.display_name, now).await {
            Ok(paired) => paired,
            Err(haruspex::invite::PairRefusal::UsernameTaken) => {
                let resp = PairResponse::err(PairResponseReason::UsernameTaken);
                return write_line(send, &serde_json::to_string(&resp).unwrap()).await;
            }
            Err(haruspex::invite::PairRefusal::InvalidCode) => {
                let resp = PairResponse::err(PairResponseReason::InvalidCode);
                return write_line(send, &serde_json::to_string(&resp).unwrap()).await;
            }
            Err(haruspex::invite::PairRefusal::Store(error)) => {
                warn!(
                    target: "cenotaph",
                    peer_id = %peer_id,
                    display_name = %req.display_name,
                    error = %error,
                    "pair_request: store failure while pairing"
                );
                let resp = PairResponse::err(PairResponseReason::InvalidCode);
                return write_line(send, &serde_json::to_string(&resp).unwrap()).await;
            }
        };

    {
        let mut guard = state.lock().unwrap_or_else(|p| p.into_inner());
        let mut session = wire::PlayerSession::ensure_active(guard.session.take());
        session.join(peer_id);
        guard.session = Some(session);
    }

    info!(
        target: "cenotaph",
        peer_id = %peer_id,
        display_name = %req.display_name,
        grants_role = ?grants_role,
        "pair_request: accepted, peer joined session"
    );

    if spent_admin_bootstrap {
        state::ensure_current_pairing_code(state, None).await;
    }

    let response = PairResponse::ok();
    write_line(send, &serde_json::to_string(&response).unwrap()).await
}

pub(crate) fn is_get_status_line(raw: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(raw)
        .ok()
        .and_then(|v| v.get("command").and_then(|c| c.as_str()).map(String::from))
        .is_some_and(|c| c == "get_status")
}

async fn command_loop(
    peer_id: &str,
    role: PeerRole,
    first_line: String,
    reader: &mut BufReader<iroh::endpoint::RecvStream>,
    send: &mut iroh::endpoint::SendStream,
    state: &SharedPairingState,
    dispatch_tx: &PairingDispatchTx,
) -> Result<(), String> {
    let mut current = Some(first_line);
    while let Some(raw) = current.take() {
        let ack = process_command_line(peer_id, role, &raw, state, dispatch_tx).await;
        write_line(send, &serde_json::to_string(&ack).unwrap()).await?;

        let mut buf = String::new();
        // TEMP: measuring how long it takes to receive the NEXT line off
        // the wire - if this is where the multi-second gap lives (rather
        // than in dispatch/resolve), that points at the connection itself
        // (relay throttling) rather than at anything JS-side. remove once
        // confirmed either way.
        let read_start = std::time::Instant::now();
        match reader.read_line(&mut buf).await {
            Ok(0) => break,
            Err(_) => break,
            Ok(n) => {
                info!(
                    target: "cenotaph",
                    peer = %peer_id,
                    bytes = n,
                    elapsed_ms = read_start.elapsed().as_millis(),
                    "CENOTAPH_QUEUE_TRACE: command_loop: read next line off the wire"
                );
                current = Some(buf.trim_end().to_string());
            }
        }
    }
    Ok(())
}

async fn process_command_line(
    peer_id: &str,
    role: PeerRole,
    raw: &str,
    state: &SharedPairingState,
    dispatch_tx: &PairingDispatchTx,
) -> CommandAck {
    let allowed = {
        let mut guard = state.lock().unwrap_or_else(|p| p.into_inner());
        let mut session = wire::PlayerSession::ensure_active(guard.session.take());
        let ok = is_get_status_line(raw) || session.is_peer_allowed(peer_id, Some(role));
        if !ok {
            // this branch previously had NO logging at all - a command
            // rejected here (session membership failed, and the peer's
            // trust-store role wasn't Admin - see PlayerSession::
            // is_peer_allowed's own doc comment) never reaches dispatch_tx,
            // so it's invisible to every JS-side/dispatch-bridge trace
            // downstream. found live: a queue push that silently "never
            // even queued" with zero trace anywhere was consistent with
            // being dropped right here.
            warn!(
                target: "cenotaph",
                peer = %peer_id,
                role = ?role,
                session_mode = ?session.mode,
                allowed_node_ids = ?session.allowed_node_ids,
                "CENOTAPH_QUEUE_TRACE: process_command_line REJECTED (not_in_session) - peer's role is not Admin and it's not in the current session's allowed_node_ids, command dropped before ever reaching dispatch_tx: {raw}"
            );
        }
        if ok {
            session.touch();
        }
        guard.session = Some(session);
        ok
    };
    if !allowed {
        return CommandAck::err(CommandAckReason::NotInSession);
    }

    let command: PlayerCommand = match serde_json::from_str(raw) {
        Ok(c) => c,
        Err(e) => {
            warn!(target: "cenotaph", error = %e, "failed to parse control command");
            return CommandAck::err(CommandAckReason::InvalidCommand);
        }
    };

    let (reply_tx, reply_rx) = oneshot::channel();
    let command_debug = command_summary(&command);
    if dispatch_tx
        .send(PairingDispatchRequest {
            peer_id: peer_id.to_string(),
            command,
            reply: reply_tx,
        })
        .is_err()
    {
        warn!(target: "cenotaph", peer = %peer_id, command = %command_debug, "dispatch channel closed (consumer not receiving) - returning error ack immediately");
        return CommandAck::err(CommandAckReason::InvalidCommand);
    }
    let started = std::time::Instant::now();
    // TEMP: raw.len() is the exact wire payload size rust actually
    // received - confirms/rules out base64-embedded-artwork bloat as a
    // cause of slow queue pushes. remove once confirmed either way.
    info!(target: "cenotaph", peer = %peer_id, command = %command_debug, raw_bytes = raw.len(), "CENOTAPH_QUEUE_TRACE: process_command_line: sent to dispatch_tx, awaiting reply");
    let ack = reply_rx
        .await
        .unwrap_or_else(|_| CommandAck::err(CommandAckReason::InvalidCommand));
    info!(
        target: "cenotaph",
        peer = %peer_id,
        command = %command_debug,
        elapsed_ms = started.elapsed().as_millis(),
        "process_command_line: got reply"
    );
    ack
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn is_get_status_line_detects_the_command() {
        assert!(is_get_status_line(
            r#"{"type":"control","command":"get_status"}"#
        ));
        assert!(!is_get_status_line(
            r#"{"type":"control","command":"stop"}"#
        ));
        assert!(!is_get_status_line("not json"));
    }
}
