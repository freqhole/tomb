//! the `iroh` feature: a thin transport shell over [`FriendzService`].
//!
//! iroh-specific types live in the feature-gated adapters: this file for the
//! legacy friendz handler and `peer/iroh_transport.rs` for the peer core.
//! [`FriendzProtocolHandler::accept`] does nothing but:
//! extract the caller's identity from the connection (`remote_id()`), read
//! a framed message via [`super::codec`], call [`FriendzService::dispatch`]
//! (zero iroh types in that signature), and write the response back via the
//! codec. no dispatch decision-making lives here - all message routing and
//! presence bookkeeping live in `FriendzService`/`dispatch`, not inside
//! this iroh-coupled type.

use std::sync::Arc;

use iroh::endpoint::Connection;
use iroh::protocol::{AcceptError, ProtocolHandler};
use iroh::{Endpoint, EndpointAddr, PublicKey};

use crate::acl::caller::Caller;
use crate::acl::Role;

use super::codec::{self, CodecError, GossipDigestSidecar};
use super::messages::{FriendzMessage, DISCOVERY_SWEEP_MS, FRIENDZ_ALPN, HEARTBEAT_INTERVAL_MS};
use super::service::{
    serve_registered_stream, DynamicRegisteredKind, FriendzService, RegisteredRouter,
};
use super::RegisteredMessage;

#[derive(Debug, thiserror::Error)]
pub enum FriendzTransportError {
    #[error("invalid node id: {0}")]
    InvalidNodeId(String),
    #[error("connection failed: {0}")]
    Connect(String),
    #[error("codec error: {0}")]
    Codec(#[from] CodecError),
}

/// the `iroh::protocol::ProtocolHandler` for `freqhole-friendz/1`. wraps an
/// `Arc<FriendzService>` - clone is cheap.
#[derive(Debug, Clone)]
pub struct FriendzProtocolHandler {
    service: Arc<FriendzService>,
    router: Arc<RegisteredRouter>,
}

impl FriendzProtocolHandler {
    pub fn new(service: Arc<FriendzService>) -> Self {
        Self {
            service,
            router: Arc::new(RegisteredRouter::default()),
        }
    }

    pub fn service(&self) -> &Arc<FriendzService> {
        &self.service
    }

    /// use additional registered kinds on inbound and outbound streams.
    pub fn with_registered_router(mut self, router: Arc<RegisteredRouter>) -> Self {
        self.router = router;
        self
    }

    /// open a bi-stream to `peer` over `endpoint` and send one message.
    /// fire-and-forget - does not wait for a reply (a reply, if any,
    /// arrives on the peer's own outbound connection back to us and is
    /// handled by `accept` like any other inbound message).
    ///
    /// `peer` accepts either a bare `PublicKey` (resolved via the
    /// endpoint's configured discovery/relay) or a full `EndpointAddr`
    /// with known direct addresses (bypasses discovery entirely). prefer
    /// passing a full address (e.g. from `endpoint.addr()`) whenever one
    /// is available - dialing a bare node id with no direct addresses and
    /// no discovery/relay configured (e.g. `RelayMode::Disabled`) has no
    /// path to the peer and hangs until the connection attempt times out.
    pub async fn send_message(
        &self,
        endpoint: &Endpoint,
        peer: impl Into<EndpointAddr>,
        msg: &FriendzMessage,
    ) -> Result<(), FriendzTransportError> {
        self.send_frame(endpoint, peer, codec::encode_message(msg)?)
            .await
    }

    /// send a shipped or additional kind using this handler's registry.
    pub async fn send_registered_message(
        &self,
        endpoint: &Endpoint,
        peer: impl Into<EndpointAddr>,
        msg: &RegisteredMessage<DynamicRegisteredKind>,
    ) -> Result<(), FriendzTransportError> {
        let frame = codec::encode_message_with_registry(msg, self.router.kinds())?;
        self.send_frame(endpoint, peer, frame).await
    }

    /// send a validated raw digest without stripping unknown fields.
    pub async fn send_gossip_digest(
        &self,
        endpoint: &Endpoint,
        peer: impl Into<EndpointAddr>,
        sidecar: &GossipDigestSidecar,
    ) -> Result<(), FriendzTransportError> {
        self.send_frame(endpoint, peer, codec::encode_gossip_digest(sidecar)?)
            .await
    }

    async fn send_frame(
        &self,
        endpoint: &Endpoint,
        peer: impl Into<EndpointAddr>,
        frame: Vec<u8>,
    ) -> Result<(), FriendzTransportError> {
        let addr = peer.into();
        let peer_node_id = addr.id.to_string();

        let conn = endpoint
            .connect(addr, FRIENDZ_ALPN)
            .await
            .map_err(|e| FriendzTransportError::Connect(e.to_string()))?;
        let (mut send, _recv) = conn
            .open_bi()
            .await
            .map_err(|e| FriendzTransportError::Connect(e.to_string()))?;

        tokio::io::AsyncWriteExt::write_all(&mut send, &frame)
            .await
            .map_err(CodecError::from)?;
        // dropping an unfinished send stream is an abrupt reset, not a
        // graceful close - finish() signals "no more data" so the peer's
        // read of what was just written actually completes.
        send.finish()
            .map_err(|e| FriendzTransportError::Connect(e.to_string()))?;
        // finish() only queues the FIN - it doesn't wait for the peer to
        // actually receive it. dropping `conn` right after returning here
        // closes the whole connection, which can race ahead of the peer's
        // `accept_bi()`/read (a local close can beat the peer's ack even
        // though the data was written, since quic delivery being reliable
        // once acked doesn't stop an immediate local close from arriving
        // first). wait for the peer to finish reading this stream (or a
        // short timeout as a safety net) before letting the connection
        // close on drop.
        let _ = tokio::time::timeout(std::time::Duration::from_secs(5), send.stopped()).await;
        tracing::debug!(peer = %peer_node_id.chars().take(8).collect::<String>(), "friendz: sent message on new outbound stream");
        Ok(())
    }

    /// send a heartbeat to a specific peer - see [`Self::send_message`] for
    /// the addressing tradeoffs of a bare `PublicKey` vs a full `EndpointAddr`.
    pub async fn send_heartbeat_to(
        &self,
        endpoint: &Endpoint,
        peer: impl Into<EndpointAddr>,
    ) -> Result<(), FriendzTransportError> {
        let msg = self.service.build_heartbeat().await;
        self.send_message(endpoint, peer, &msg).await
    }

    /// run the heartbeat + discovery-sweep loops until the endpoint closes.
    /// mirrors skein's `run_heartbeat_loop`: an initial announce to every
    /// friend, periodic heartbeats to online peers, a timeout sweep
    /// (delegated to `FriendzService::sweep_timeouts`), and periodic probes
    /// of offline friends. call this from a spawned task.
    pub async fn run_heartbeat_loop<F>(&self, endpoint: Endpoint, get_friend_ids: F)
    where
        F: Fn() -> Vec<String> + Send + Sync + 'static,
    {
        let mut heartbeat_interval =
            tokio::time::interval(std::time::Duration::from_millis(HEARTBEAT_INTERVAL_MS));
        let mut discovery_interval =
            tokio::time::interval(std::time::Duration::from_millis(DISCOVERY_SWEEP_MS));

        for peer_id in get_friend_ids() {
            let addr = match bare_addr(&peer_id) {
                Ok(addr) => addr,
                Err(_) => {
                    tracing::debug!("friendz: invalid friend node id");
                    continue;
                }
            };
            if self.send_heartbeat_to(&endpoint, addr).await.is_err() {
                tracing::debug!("friendz: initial announce failed");
            }
        }

        loop {
            tokio::select! {
                _ = heartbeat_interval.tick() => {
                    for peer_id in self.service.online_peers().await {
                        let addr = match bare_addr(&peer_id) {
                            Ok(addr) => addr,
                            Err(_) => {
                                tracing::debug!("friendz: invalid friend node id");
                                continue;
                            }
                        };
                        if self.send_heartbeat_to(&endpoint, addr).await.is_err() {
                            tracing::debug!("friendz: heartbeat failed");
                        }
                    }
                    for _id in self.service.sweep_timeouts().await {
                        tracing::debug!("friendz: peer offline (timeout)");
                    }
                }
                _ = discovery_interval.tick() => {
                    for peer_id in get_friend_ids() {
                        if !self.service.is_online(&peer_id).await {
                            if let Ok(addr) = bare_addr(&peer_id) {
                                let _ = self.send_heartbeat_to(&endpoint, addr).await;
                            }
                        }
                    }
                }
            }
        }
    }
}

/// resolves a bare friend-id string into an `EndpointAddr` with no known
/// direct addresses - resolvable only via the endpoint's configured
/// discovery/relay. [`FriendzProtocolHandler::run_heartbeat_loop`]'s
/// caller supplies friend ids, not full addresses, so its own heartbeat
/// sends always go through this discovery-dependent path; a caller that
/// has a real `EndpointAddr` on hand should call
/// [`FriendzProtocolHandler::send_message`]/`send_heartbeat_to` directly
/// instead of routing through the loop.
fn bare_addr(peer_id: &str) -> Result<EndpointAddr, FriendzTransportError> {
    peer_id
        .parse::<PublicKey>()
        .map(EndpointAddr::from)
        .map_err(|e| FriendzTransportError::InvalidNodeId(format!("{e}")))
}

impl ProtocolHandler for FriendzProtocolHandler {
    async fn accept(&self, connection: Connection) -> Result<(), AcceptError> {
        let node_id = connection.remote_id().to_string();
        tracing::info!(peer = %node_id.chars().take(8).collect::<String>(), "friendz: accepted inbound connection");

        // the caller's role is a transport/app concern this handler does
        // not resolve (haruspex's acl evaluator needs an identity lookup +
        // resource context this thin shell doesn't have) - a real
        // deployment wraps this handler (or replaces `Role::Viewer` here)
        // with its own resolution before calling `dispatch`.
        let caller = Caller::new(node_id.clone(), Role::Viewer);

        let (mut send, mut recv) = connection.accept_bi().await.inspect_err(|_| {
            tracing::warn!(
                code = "transport.accept_stream_failed",
                "failed to accept bi stream"
            );
        })?;

        if let Err(_error) =
            serve_registered_stream(&self.service, &caller, &self.router, &mut recv, &mut send)
                .await
        {
            tracing::warn!(code = "transport.stream_failed", "stream failed");
        }

        Ok(())
    }

    async fn shutdown(&self) {
        tracing::debug!("friendz: protocol handler shutting down");
    }
}

/// a loopback address for a relay-less test endpoint. `endpoint.addr()`
/// only lists the interface addresses iroh has discovered so far (the lan
/// ip, published asynchronously), so dialing it depends on the host's
/// network and can stall until a test timeout; the bound socket's port on
/// 127.0.0.1 is always reachable.
#[cfg(test)]
pub(crate) fn loopback_addr(endpoint: &Endpoint) -> EndpointAddr {
    let port = endpoint
        .bound_sockets()
        .into_iter()
        .find(std::net::SocketAddr::is_ipv4)
        .expect("endpoint bound an ipv4 socket")
        .port();
    EndpointAddr::new(endpoint.id()).with_ip_addr((std::net::Ipv4Addr::LOCALHOST, port).into())
}
