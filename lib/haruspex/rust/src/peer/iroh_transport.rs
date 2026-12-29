//! iroh transport for the peer core.
//!
//! authentication follows the node-key strategy: the iroh connection proves
//! the remote holds the secret key for its node id, and that key is the device
//! key. `from` is the remote node id mapped to a peer key, so no additional
//! proof is required. if the node and device keys diverge, use signed bind.

use std::{
    fs::OpenOptions,
    io::{self, Write},
    path::Path,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;

use async_trait::async_trait;
use iroh::{
    endpoint::presets,
    endpoint::{
        ConnectError, ConnectWithOptsError, ConnectingError, Connection, ConnectionError,
        RecvStream, SendStream,
    },
    protocol::{AcceptError, ProtocolHandler, Router},
    Endpoint, EndpointAddr, SecretKey,
};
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
const DIAL_TIMEOUT: Duration = Duration::from_secs(10);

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
    handler: Arc<Mutex<Option<(u64, StreamHandler)>>>,
    next_handler_id: AtomicU64,
    unmapped_node_id_count: Arc<AtomicU64>,
    closing: Closing,
    router: Router,
    shutdown_lock: AsyncMutex<()>,
    dial_slots: tokio::sync::Semaphore,
    next_dial: AsyncMutex<tokio::time::Instant>,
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
            handler,
            next_handler_id: AtomicU64::new(0),
            unmapped_node_id_count,
            closing,
            router,
            shutdown_lock: AsyncMutex::new(()),
            dial_slots: tokio::sync::Semaphore::new(4),
            next_dial: AsyncMutex::new(tokio::time::Instant::now()),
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
        self.dial_slots.close();
        let closing = std::mem::take(&mut *self.closing.lock().unwrap());
        let _ = tokio::time::timeout(DIAL_TIMEOUT, closing.join_all()).await;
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

#[async_trait]
impl Transport for IrohTransport {
    fn self_key(&self) -> &PeerKey {
        &self.self_key
    }

    async fn dial(&self, to: &PeerKey) -> Result<Box<dyn Stream>, DialError> {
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
            if addr.id != node_id {
                return Err(DialError::new(
                    DialErrorKind::Refused,
                    Some("address book returned an address for a different node id".to_owned()),
                ));
            }
            let _slot = self.dial_slots.acquire().await.map_err(|_| {
                DialError::new(
                    DialErrorKind::Refused,
                    Some("iroh transport has closed".into()),
                )
            })?;
            {
                let mut next = self.next_dial.lock().await;
                tokio::time::sleep_until(*next).await;
                *next = tokio::time::Instant::now() + Duration::from_millis(100);
            }
            if self.dial_slots.is_closed() {
                return Err(DialError::new(
                    DialErrorKind::Refused,
                    Some("iroh transport has closed".into()),
                ));
            }

            let connection = match tokio::time::timeout(
                DIAL_TIMEOUT,
                self.endpoint.connect(addr, HARUSPEX_ALPN),
            )
            .await
            {
                Ok(Ok(connection)) => connection,
                Ok(Err(error)) => return Err(connect_error(error)),
                Err(_) => {
                    return Err(DialError::new(
                        DialErrorKind::Timeout,
                        Some("iroh connection timed out".to_owned()),
                    ));
                }
            };
            let (send, recv) = match tokio::time::timeout(DIAL_TIMEOUT, connection.open_bi()).await
            {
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
        let (send, recv) = connection.accept_bi().await.inspect_err(|_| {
            tracing::warn!(
                code = "peer_transport.accept_stream_failed",
                %peer,
                "iroh transport could not accept a stream"
            );
        })?;
        let stream = Box::new(IrohStream::new(
            connection,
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
            handler(from, stream).await.map_err(|error| {
                tracing::warn!(
                    code = "transport.handler_failed",
                    %peer,
                    error_kind = ?error.kind(),
                    "iroh transport stream handler failed"
                );
                AcceptError::from_err(error)
            })?;
        } else {
            tracing::debug!(%peer, "iroh transport refused a stream without a handler");
            stream.close();
        }
        Ok(())
    }

    async fn shutdown(&self) {}
}

struct IrohStream {
    connection: Connection,
    send: Arc<AsyncMutex<SendStream>>,
    recv: Arc<AsyncMutex<RecvStream>>,
    closing: Closing,
}

impl IrohStream {
    fn new(connection: Connection, send: SendStream, recv: RecvStream, closing: Closing) -> Self {
        Self {
            connection,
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

    fn close(&self) {
        let send = Arc::clone(&self.send);
        let recv = Arc::clone(&self.recv);
        let connection = self.connection.clone();
        match tokio::runtime::Handle::try_current() {
            Ok(runtime) => {
                let mut closing = self.closing.lock().unwrap();
                while closing.try_join_next().is_some() {}
                closing.spawn_on(close_stream(connection, send, recv), &runtime);
            }
            Err(_) => connection.close(0u32.into(), b"stream closed"),
        }
    }
}

async fn close_stream(
    connection: Connection,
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
    let _ = tokio::time::timeout(DIAL_TIMEOUT, stopped).await;
    drop(connection);
}

fn invalid_data(error: serde_json::Error) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, error)
}

fn connect_error(error: ConnectError) -> DialError {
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
