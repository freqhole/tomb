//! iroh transport for the peer core.
//!
//! authentication follows the node-key strategy: the iroh connection proves
//! the remote holds the secret key for its node id, and that key is the device
//! key. `from` is the remote node id mapped to a peer key, so no additional
//! proof is required. if the node and device keys diverge, use signed bind.

use std::{
    collections::HashMap,
    fs::OpenOptions,
    io::{self, Write},
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;

use async_trait::async_trait;
use iroh::{
    address_lookup::memory::MemoryLookup,
    endpoint::presets,
    endpoint::{
        ConnectError, ConnectWithOptsError, ConnectingError, Connection, ConnectionError,
        RecvStream, SendStream,
    },
    protocol::{AcceptError, ProtocolHandler, Router},
    Endpoint, EndpointAddr, EndpointId, RelayUrl, SecretKey, TransportAddr,
};
use iroh_util::connection_pool::{ConnectionPool, ConnectionRef, Options, PoolConnectError};
use tokio::{sync::Mutex as AsyncMutex, task::JoinSet};

use crate::{
    identity::{Ed25519Signer, PeerKey},
    peer::{
        Cancel, ChangeHook, DialError, DialErrorKind, PeerBridge, PeerCore, PeerOptions,
        PeerRelayOptions, RandomIds, Stream, StreamHandler, SystemClock, Transport,
    },
    protocol::{codec, FriendzMessage},
    record::{Envelope, Enveloped},
    relay::RelayStore,
    social::{
        AppGrantBody, DeltaOperation, PresenceAudience, Reachability, Scope, ScopedVerb,
        SenderProfile, SocialDelta, SocialRecord, SocialStore, Verb,
    },
};

use super::iroh_key_map::{node_id_from_peer_key, peer_key_from_node_id};

const HARUSPEX_ALPN: &[u8] = b"haruspex/1";
const DIAL_TIMEOUT: Duration = Duration::from_secs(30);
const STREAM_CLOSE_TIMEOUT: Duration = Duration::from_secs(10);
const POOL_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_INBOUND_STREAMS: usize = 32;

/// resolves a peer key to its iroh endpoint address when direct address hints
/// are available.
pub trait IrohAddressBook: Send + Sync {
    fn resolve(&self, peer: &PeerKey) -> Option<EndpointAddr>;
}

/// a key and iroh transport opened from one persistent device key.
pub struct IrohTransportRuntime {
    pub secret: [u8; 32],
    pub key: PeerKey,
    pub transport: Arc<IrohTransport>,
}

/// loads or creates the device key and starts the iroh transport.
pub async fn open_iroh_transport(data_dir: &Path) -> Result<IrohTransportRuntime, String> {
    tokio::fs::create_dir_all(data_dir)
        .await
        .map_err(|error| format!("could not create data directory: {error}"))?;
    let secret = load_or_create_key(data_dir)?;
    let signer = Arc::new(Ed25519Signer::from_seed(&secret));
    let key = signer.key().clone();
    let endpoint = Endpoint::builder(presets::Minimal)
        .secret_key(SecretKey::from_bytes(&secret))
        .bind()
        .await
        .map_err(|error| format!("could not start iroh endpoint: {error}"))?;
    let transport = Arc::new(
        IrohTransport::new(endpoint, key.clone(), None)
            .map_err(|error| format!("could not start iroh transport: {error}"))?,
    );
    Ok(IrohTransportRuntime {
        secret,
        key,
        transport,
    })
}

/// a bridge and key opened with the standard iroh peer options.
pub struct IrohPeer {
    pub key: PeerKey,
    pub bridge: PeerBridge,
}

impl IrohPeer {
    /// closes the peer and its transport.
    pub async fn shutdown(&self) -> Result<(), super::BridgeError> {
        self.bridge.shutdown().await
    }
}

/// opens sqlite-backed social and relay stores with a persistent iroh peer.
pub async fn open_iroh_peer(
    runtime: IrohTransportRuntime,
    identity: SenderProfile,
    social: Arc<dyn SocialStore>,
    relay: Arc<dyn RelayStore>,
    on_change: Option<ChangeHook>,
) -> Result<IrohPeer, String> {
    grant_peer_core(social.as_ref()).await?;
    let signer = Arc::new(Ed25519Signer::from_seed(&runtime.secret));
    let mut options = PeerOptions::new(
        identity,
        social,
        runtime.transport,
        signer,
        Arc::new(SystemClock::new()),
        Arc::new(RandomIds),
    );
    options.reachability = Reachability::Friends;
    options.relay = Some(PeerRelayOptions::new(relay));
    options.on_change = on_change;
    let core =
        PeerCore::open(options).map_err(|error| format!("could not open peer core: {error}"))?;
    core.set_presence_audience(PresenceAudience::Friends)
        .await
        .map_err(|error| format!("could not set presence audience: {error}"))?;
    Ok(IrohPeer {
        key: runtime.key,
        bridge: PeerBridge::new(core),
    })
}

pub(crate) async fn grant_peer_core(store: &dyn SocialStore) -> Result<(), String> {
    let grant = Enveloped::new(
        Envelope::new("peer-core-friends-grant", 1).map_err(|error| error.to_string())?,
        AppGrantBody::new(
            crate::peer::PEER_CORE_APP,
            [Verb::Read, Verb::Write]
                .into_iter()
                .map(|verb| {
                    ScopedVerb::new(
                        Scope::Dataset {
                            name: "friends".into(),
                        },
                        verb,
                    )
                })
                .collect(),
            1,
            None,
        ),
    )
    .map_err(|error| error.to_string())?;
    let mut tx = store.begin().await.map_err(|error| error.to_string())?;
    tx.apply(SocialDelta {
        operations: vec![DeltaOperation::Upsert {
            record: SocialRecord::AppGrant(grant),
        }],
        ..SocialDelta::default()
    })
    .await
    .map_err(|error| error.to_string())?;
    tx.commit().await.map_err(|error| error.to_string())
}

/// loads a persisted iroh device key or creates one under `data_dir`.
pub fn load_or_create_key(data_dir: &Path) -> Result<[u8; 32], String> {
    let path = data_dir.join("iroh-secret-key");
    if let Ok(metadata) = std::fs::symlink_metadata(&path) {
        if !metadata.file_type().is_file() {
            return Err("device key path is not a regular file".into());
        }
        #[cfg(unix)]
        std::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o600))
            .map_err(|error| error.to_string())?;
        return std::fs::read(path)
            .map_err(|error| error.to_string())?
            .try_into()
            .map_err(|_| "stored device key has an invalid length".into());
    }

    let key = SecretKey::generate().to_bytes();
    let mut file = OpenOptions::new();
    file.write(true).create_new(true);
    #[cfg(unix)]
    file.mode(0o600);
    let mut file = match file.open(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            return std::fs::read(path)
                .map_err(|error| error.to_string())?
                .try_into()
                .map_err(|_| "stored device key has an invalid length".into());
        }
        Err(error) => return Err(error.to_string()),
    };
    file.write_all(&key)
        .and_then(|()| file.sync_all())
        .map_err(|error| error.to_string())?;
    Ok(key)
}

/// a peer-core transport backed by iroh's authenticated endpoint connections.
pub struct IrohTransport {
    endpoint: Endpoint,
    self_key: PeerKey,
    address_book: Option<Arc<dyn IrohAddressBook>>,
    dial_timeout: Duration,
    handler: Arc<Mutex<Option<(u64, StreamHandler)>>>,
    next_handler_id: AtomicU64,
    unmapped_node_id_count: Arc<AtomicU64>,
    closing: Closing,
    router: Router,
    shutdown_lock: AsyncMutex<()>,
    pool: Mutex<Option<ConnectionPool>>,
    hints: MemoryLookup,
    stopped: AtomicBool,
    connection_meter: Arc<Mutex<ConnectionMeter>>,
}

#[derive(Default)]
struct ConnectionMeter {
    pending: HashMap<EndpointId, HashMap<PeerKey, usize>>,
    minute: u64,
    counts: HashMap<PeerKey, u32>,
}

struct PendingIdentity {
    meter: Arc<Mutex<ConnectionMeter>>,
    node_id: EndpointId,
    identity: PeerKey,
}

impl PendingIdentity {
    fn new(meter: Arc<Mutex<ConnectionMeter>>, node_id: EndpointId, identity: &PeerKey) -> Self {
        *meter
            .lock()
            .unwrap()
            .pending
            .entry(node_id)
            .or_default()
            .entry(identity.clone())
            .or_default() += 1;
        Self {
            meter,
            node_id,
            identity: identity.clone(),
        }
    }
}

impl Drop for PendingIdentity {
    fn drop(&mut self) {
        let mut meter = self.meter.lock().unwrap();
        if let Some(identities) = meter.pending.get_mut(&self.node_id) {
            if let Some(count) = identities.get_mut(&self.identity) {
                *count -= 1;
                if *count == 0 {
                    identities.remove(&self.identity);
                }
            }
            if identities.is_empty() {
                meter.pending.remove(&self.node_id);
            }
        }
    }
}

impl ConnectionMeter {
    fn record(&mut self, node_id: EndpointId) {
        let identity = self
            .pending
            .get(&node_id)
            .filter(|identities| identities.len() == 1)
            .and_then(|identities| identities.keys().next().cloned());
        let attributed = identity.is_some();
        let Some(identity) = identity.or_else(|| peer_key_from_node_id(&node_id.to_string()))
        else {
            tracing::warn!(
                code = "transport.connection_meter_unmapped",
                "iroh connection could not be counted"
            );
            return;
        };
        let minute = match SystemTime::now().duration_since(UNIX_EPOCH) {
            Ok(now) => now.as_secs() / 60,
            Err(_) => {
                tracing::warn!(
                    code = "transport.connection_meter_clock",
                    "iroh connection counter clock is invalid"
                );
                0
            }
        };
        if self.minute != minute {
            self.minute = minute;
            self.counts.clear();
        }
        let connections = self.counts.entry(identity.clone()).or_default();
        *connections += 1;
        let peer = hex::encode(&identity.public_key[..identity.public_key.len().min(4)]);
        tracing::info!(code = "transport.connections_opened", %peer, connections, attributed, "iroh connections opened this minute");
    }
}

/// streams still flushing their last frames; shutdown waits for them.
type Closing = Arc<Mutex<JoinSet<()>>>;

impl IrohTransport {
    /// registers the `haruspex/1` handler on `endpoint`.
    pub fn new(
        endpoint: Endpoint,
        self_key: PeerKey,
        address_book: Option<Arc<dyn IrohAddressBook>>,
    ) -> Result<Self, DialError> {
        Self::new_with_dial_timeout(endpoint, self_key, address_book, DIAL_TIMEOUT)
    }

    /// registers the handler with a custom timeout for connecting and opening an outgoing stream.
    pub fn new_with_dial_timeout(
        endpoint: Endpoint,
        self_key: PeerKey,
        address_book: Option<Arc<dyn IrohAddressBook>>,
        dial_timeout: Duration,
    ) -> Result<Self, DialError> {
        let endpoint_key = peer_key_from_node_id(&endpoint.id().to_string()).ok_or_else(|| {
            DialError::new(
                DialErrorKind::Refused,
                Some("endpoint node id uses an unsupported key scheme".to_owned()),
            )
        })?;
        if endpoint_key != self_key {
            return Err(DialError::new(
                DialErrorKind::Refused,
                Some("self key does not match the endpoint node id".to_owned()),
            ));
        }

        let handler = Arc::new(Mutex::new(None));
        let unmapped_node_id_count = Arc::new(AtomicU64::new(0));
        let closing = Closing::default();
        let connection_meter = Arc::new(Mutex::new(ConnectionMeter::default()));
        let hints = MemoryLookup::new();
        endpoint
            .address_lookup()
            .map_err(|error| DialError::new(DialErrorKind::Refused, Some(error.to_string())))?
            .add(hints.clone());
        let mut options = Options::default();
        options.idle_timeout = POOL_IDLE_TIMEOUT;
        options.connect_timeout = dial_timeout;
        options = options.with_on_connected({
            let meter = Arc::clone(&connection_meter);
            move |_endpoint, connection| {
                let meter = Arc::clone(&meter);
                async move {
                    meter.lock().unwrap().record(connection.remote_id());
                    Ok(())
                }
            }
        });
        let pool = ConnectionPool::new(endpoint.clone(), HARUSPEX_ALPN, options);
        let router = Router::builder(endpoint.clone())
            .accept(
                HARUSPEX_ALPN,
                IrohProtocolHandler {
                    handler: Arc::clone(&handler),
                    unmapped_node_id_count: Arc::clone(&unmapped_node_id_count),
                    closing: Arc::clone(&closing),
                },
            )
            .spawn();

        Ok(Self {
            endpoint,
            self_key,
            address_book,
            dial_timeout,
            handler,
            next_handler_id: AtomicU64::new(0),
            unmapped_node_id_count,
            closing,
            router,
            shutdown_lock: AsyncMutex::new(()),
            pool: Mutex::new(Some(pool)),
            hints,
            stopped: AtomicBool::new(false),
            connection_meter,
        })
    }

    /// number of authenticated inbound connections whose node ids could not
    /// be represented by the configured key-scheme table.
    pub fn unmapped_node_id_count(&self) -> u64 {
        self.unmapped_node_id_count.load(Ordering::Relaxed)
    }

    /// closes the listener and all active connections.
    pub async fn shutdown(&self) -> io::Result<()> {
        let _guard = self.shutdown_lock.lock().await;
        self.stopped.store(true, Ordering::Release);
        let pool = self.pool.lock().unwrap().take();
        let closing = std::mem::take(&mut *self.closing.lock().unwrap());
        let _ = tokio::time::timeout(STREAM_CLOSE_TIMEOUT, closing.join_all()).await;
        drop(pool);
        let result = self.router.shutdown().await.map_err(io::Error::other);
        self.endpoint.close().await;
        result
    }
}

impl Drop for IrohTransport {
    fn drop(&mut self) {
        if self.endpoint.is_closed() {
            return;
        }
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let router = self.router.clone();
            runtime.spawn(async move {
                if let Err(_error) = router.shutdown().await {
                    tracing::error!(
                        code = "transport.shutdown_failed",
                        "could not shut down iroh transport"
                    );
                }
            });
        } else {
            tracing::warn!(
                code = "transport.shutdown_no_runtime",
                "iroh transport dropped without a runtime for shutdown"
            );
        }
    }
}

impl IrohTransport {
    async fn dial_for(
        &self,
        to: &PeerKey,
        identity: &PeerKey,
    ) -> Result<Box<dyn Stream>, DialError> {
        let result: Result<Box<dyn Stream>, DialError> = async {
            let node_id = node_id_from_peer_key(to).ok_or_else(|| {
                DialError::new(
                    DialErrorKind::Refused,
                    Some("peer key uses an unsupported key scheme or format".to_owned()),
                )
            })?;
            let addr = self
                .address_book
                .as_ref()
                .and_then(|book| book.resolve(to))
                .unwrap_or_else(|| EndpointAddr::from(node_id));
            let addr = with_own_relays(addr, self.endpoint.addr().relay_urls().cloned());
            if addr.id != node_id {
                return Err(DialError::new(
                    DialErrorKind::Refused,
                    Some("address book returned an address for a different node id".to_owned()),
                ));
            }
            if self.stopped.load(Ordering::Acquire) {
                return Err(DialError::new(
                    DialErrorKind::Refused,
                    Some("iroh transport has closed".into()),
                ));
            }
            if !addr.addrs.is_empty() {
                self.hints.set_endpoint_info(addr);
            } else {
                self.hints.remove_endpoint_info(node_id);
            }
            let pool = self.pool.lock().unwrap().clone().ok_or_else(|| {
                DialError::new(
                    DialErrorKind::Refused,
                    Some("iroh transport has closed".into()),
                )
            })?;
            let _identity =
                PendingIdentity::new(Arc::clone(&self.connection_meter), node_id, identity);
            let pooled = Arc::new(pool.get_or_connect(node_id).await.map_err(pool_error)?);
            if self.stopped.load(Ordering::Acquire) {
                return Err(DialError::new(
                    DialErrorKind::Refused,
                    Some("iroh transport has closed".into()),
                ));
            }
            let connection = (**pooled).clone();
            let (send, recv) =
                match tokio::time::timeout(self.dial_timeout, connection.open_bi()).await {
                    Ok(Ok(streams)) => streams,
                    Ok(Err(error)) => return Err(connection_error(error)),
                    Err(_) => {
                        return Err(DialError::new(
                            DialErrorKind::Timeout,
                            Some("iroh stream open timed out".to_owned()),
                        ));
                    }
                };

            Ok::<Box<dyn Stream>, DialError>(Box::new(IrohStream::new(
                connection,
                Some(pooled),
                send,
                recv,
                Arc::clone(&self.closing),
            )))
        }
        .await;
        let peer = hex::encode(&to.public_key[..to.public_key.len().min(4)]);
        match &result {
            Ok(_) => tracing::debug!(%peer, "iroh transport dial succeeded"),
            Err(error) => tracing::warn!(
                code = "transport.dial_failed",
                %peer,
                error_kind = %error.kind,
                "iroh transport dial failed"
            ),
        }
        result
    }
}

#[async_trait]
impl Transport for IrohTransport {
    fn self_key(&self) -> &PeerKey {
        &self.self_key
    }

    async fn dial(&self, to: &PeerKey) -> Result<Box<dyn Stream>, DialError> {
        self.dial_for(to, to).await
    }

    async fn dial_for_identity(
        &self,
        to: &PeerKey,
        identity: &PeerKey,
    ) -> Result<Box<dyn Stream>, DialError> {
        self.dial_for(to, identity).await
    }

    fn on_stream(&self, handler: StreamHandler) -> Cancel {
        let id = self.next_handler_id.fetch_add(1, Ordering::Relaxed);
        *self.handler.lock().unwrap() = Some((id, handler));
        let handler = Arc::downgrade(&self.handler);
        Cancel::new(move || {
            if let Some(handler) = handler.upgrade() {
                let mut registered = handler.lock().unwrap();
                if registered
                    .as_ref()
                    .is_some_and(|(registered_id, _)| *registered_id == id)
                {
                    *registered = None;
                }
            }
        })
    }

    async fn shutdown(&self) -> io::Result<()> {
        IrohTransport::shutdown(self).await
    }
}

#[derive(Clone)]
struct IrohProtocolHandler {
    handler: Arc<Mutex<Option<(u64, StreamHandler)>>>,
    unmapped_node_id_count: Arc<AtomicU64>,
    closing: Closing,
}

impl std::fmt::Debug for IrohProtocolHandler {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("IrohProtocolHandler")
            .field(
                "unmapped_node_id_count",
                &self.unmapped_node_id_count.load(Ordering::Relaxed),
            )
            .finish_non_exhaustive()
    }
}

impl ProtocolHandler for IrohProtocolHandler {
    async fn accept(&self, connection: Connection) -> Result<(), AcceptError> {
        let node_id = connection.remote_id().to_string();
        let peer = &node_id[..8];
        let Some(from) = peer_key_from_node_id(&node_id) else {
            self.unmapped_node_id_count.fetch_add(1, Ordering::Relaxed);
            tracing::warn!(
                code = "transport.unmapped_peer",
                %peer,
                "iroh transport closed a connection with an unmapped node id"
            );
            connection.close(0u32.into(), b"unmapped node id");
            return Ok(());
        };
        tracing::debug!(%peer, "iroh transport accepted a mapped connection");
        let mut handlers = JoinSet::new();
        loop {
            tokio::select! {
                completed = handlers.join_next(), if !handlers.is_empty() => {
                    if let Some(Err(_)) = completed {
                        tracing::warn!(
                            code = "transport.handler_task_failed",
                            %peer,
                            "iroh transport stream handler task failed"
                        );
                    }
                }
                incoming = connection.accept_bi() => {
                    let (mut send, mut recv) = match incoming {
                        Ok(streams) => streams,
                        Err(error) => {
                            if !matches!(
                                error,
                                ConnectionError::ApplicationClosed(_)
                                    | ConnectionError::LocallyClosed
                                    | ConnectionError::TimedOut
                            ) {
                                tracing::warn!(
                                    code = "peer_transport.accept_stream_failed",
                                    %peer,
                                    "iroh transport could not accept a stream"
                                );
                            }
                            break;
                        }
                    };
                    if handlers.len() >= MAX_INBOUND_STREAMS {
                        let _ = send.reset(0u32.into());
                        let _ = recv.stop(0u32.into());
                        tracing::debug!(%peer, "iroh transport refused an excess stream");
                        continue;
                    }
                    let stream = Box::new(IrohStream::new(
                        connection.clone(),
                        None,
                        send,
                        recv,
                        Arc::clone(&self.closing),
                    ));
                    let handler = self
                        .handler
                        .lock()
                        .unwrap()
                        .as_ref()
                        .map(|(_, handler)| Arc::clone(handler));
                    if let Some(handler) = handler {
                        let from = from.clone();
                        let peer = peer.to_owned();
                        handlers.spawn(async move {
                            if let Err(error) = handler(from, stream).await {
                                tracing::warn!(
                                    code = "transport.handler_failed",
                                    %peer,
                                    error_kind = ?error.kind(),
                                    "iroh transport stream handler failed"
                                );
                            }
                        });
                    } else {
                        tracing::debug!(%peer, "iroh transport refused a stream without a handler");
                        stream.close();
                    }
                }
            }
        }
        if tokio::time::timeout(STREAM_CLOSE_TIMEOUT, async {
            while let Some(result) = handlers.join_next().await {
                if result.is_err() {
                    tracing::warn!(
                        code = "transport.handler_drain_failed",
                        %peer,
                        "iroh transport stream handler task failed while draining"
                    );
                }
            }
        })
        .await
        .is_err()
        {
            tracing::warn!(
                code = "transport.handler_drain_timeout",
                %peer,
                "iroh transport stream handlers did not finish in time"
            );
        }
        Ok(())
    }

    async fn shutdown(&self) {}
}

struct IrohStream {
    connection: Connection,
    pool_ref: Option<Arc<ConnectionRef>>,
    send: Arc<AsyncMutex<SendStream>>,
    recv: Arc<AsyncMutex<RecvStream>>,
    closing: Closing,
}

impl IrohStream {
    fn new(
        connection: Connection,
        pool_ref: Option<Arc<ConnectionRef>>,
        send: SendStream,
        recv: RecvStream,
        closing: Closing,
    ) -> Self {
        Self {
            connection,
            pool_ref,
            send: Arc::new(AsyncMutex::new(send)),
            recv: Arc::new(AsyncMutex::new(recv)),
            closing,
        }
    }
}

#[async_trait]
impl Stream for IrohStream {
    async fn send(&self, frame: Vec<u8>) -> io::Result<()> {
        let message = serde_json::from_slice::<FriendzMessage>(&frame).map_err(invalid_data)?;
        let framed = codec::encode_message(&message).map_err(io::Error::other)?;
        self.send
            .lock()
            .await
            .write_all(&framed)
            .await
            .map_err(io::Error::other)
    }

    async fn next_frame(&self) -> io::Result<Option<Vec<u8>>> {
        match codec::read_raw_payload(&mut *self.recv.lock().await).await {
            Ok(frame) => Ok(Some(frame)),
            Err(codec::CodecError::StreamClosed) => Ok(None),
            Err(error) => Err(io::Error::other(error)),
        }
    }

    fn close_stale(&self) {
        if self.pool_ref.is_some() {
            self.connection
                .close(0u32.into(), b"reply deadline expired");
        } else {
            self.close();
        }
    }

    fn close(&self) {
        let send = Arc::clone(&self.send);
        let recv = Arc::clone(&self.recv);
        let connection = self.connection.clone();
        let pool_ref = self.pool_ref.clone();
        match tokio::runtime::Handle::try_current() {
            Ok(runtime) => {
                let mut closing = self.closing.lock().unwrap();
                while closing.try_join_next().is_some() {}
                closing.spawn_on(close_stream(connection, pool_ref, send, recv), &runtime);
            }
            Err(_) => connection.close(0u32.into(), b"stream closed"),
        }
    }
}

async fn close_stream(
    connection: Connection,
    _pool_ref: Option<Arc<ConnectionRef>>,
    send: Arc<AsyncMutex<SendStream>>,
    recv: Arc<AsyncMutex<RecvStream>>,
) {
    let stopped = {
        let mut send = send.lock().await;
        if send.finish().is_err() {
            tracing::debug!("iroh transport could not finish the send stream");
        }
        send.stopped()
    };
    if recv.lock().await.stop(0u32.into()).is_err() {
        tracing::debug!("iroh transport could not stop the receive stream");
    }
    // dropping the last handle closes the connection at once and discards
    // whatever the peer has not acknowledged, so hold it until then.
    let _ = tokio::time::timeout(STREAM_CLOSE_TIMEOUT, stopped).await;
    drop(connection);
}

/// a bare key carries no address hints, so its dial leans on the address lookup service alone. like the browser
/// transport, also try this endpoint's own iroh relay: a peer homed there stays reachable while lookup is failing.
fn with_own_relays(addr: EndpointAddr, own: impl IntoIterator<Item = RelayUrl>) -> EndpointAddr {
    if addr.addrs.is_empty() {
        addr.with_addrs(own.into_iter().map(TransportAddr::Relay))
    } else {
        addr
    }
}

fn invalid_data(error: serde_json::Error) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, error)
}

fn pool_error(error: PoolConnectError) -> DialError {
    let kind = match &error {
        PoolConnectError::Shutdown { .. } | PoolConnectError::Closed { .. } => {
            DialErrorKind::Refused
        }
        PoolConnectError::Timeout { .. } => DialErrorKind::Timeout,
        PoolConnectError::TooManyConnections { .. }
        | PoolConnectError::TooManyPendingConnections { .. } => DialErrorKind::Busy,
        PoolConnectError::ConnectError { source, .. } => return connect_error(source),
        _ => DialErrorKind::Unreachable,
    };
    DialError::new(kind, Some(error.to_string()))
}

fn connect_error(error: &ConnectError) -> DialError {
    let kind = match error {
        ConnectError::Connect {
            source: ConnectWithOptsError::LocallyRejected { .. },
            ..
        }
        | ConnectError::Connecting {
            source:
                ConnectingError::LocallyRejected { .. } | ConnectingError::HandshakeFailure { .. },
            ..
        } => DialErrorKind::Refused,
        ConnectError::Connecting {
            source:
                ConnectingError::ConnectionError {
                    source: ConnectionError::TimedOut,
                    ..
                },
            ..
        }
        | ConnectError::Connection {
            source: ConnectionError::TimedOut,
            ..
        } => DialErrorKind::Timeout,
        ConnectError::Connection {
            source: ConnectionError::ApplicationClosed(_) | ConnectionError::VersionMismatch,
            ..
        } => DialErrorKind::Refused,
        _ => DialErrorKind::Unreachable,
    };
    DialError::new(kind, Some(error.to_string()))
}

fn connection_error(error: ConnectionError) -> DialError {
    let kind = match error {
        ConnectionError::TimedOut => DialErrorKind::Timeout,
        ConnectionError::ApplicationClosed(_) | ConnectionError::VersionMismatch => {
            DialErrorKind::Refused
        }
        _ => DialErrorKind::Unreachable,
    };
    DialError::new(kind, Some(error.to_string()))
}

#[cfg(test)]
#[path = "iroh_transport_tests.rs"]
mod tests;
