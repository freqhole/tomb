use std::{
    collections::{BTreeMap, HashMap, HashSet},
    future::{poll_fn, Future},
    io,
    sync::{mpsc::RecvTimeoutError, Arc, Mutex, Weak},
    time::Duration,
};

use async_trait::async_trait;
use tokio::{sync::mpsc, task::JoinSet};

use crate::{
    identity::PeerKey,
    peer::{Cancel, DialError, DialErrorKind, ReachableHandler, Stream, StreamHandler, Transport},
};

type Inbox = (
    mpsc::UnboundedSender<Vec<u8>>,
    mpsc::UnboundedReceiver<Vec<u8>>,
);

#[derive(Default)]
struct State {
    offline: HashSet<PeerKey>,
    handlers: HashMap<PeerKey, BTreeMap<u64, StreamHandler>>,
    reachable: HashMap<u64, (PeerKey, ReachableHandler)>,
    next_handler: u64,
    connections: Vec<Weak<Connection>>,
    tasks: JoinSet<io::Result<()>>,
    dials: HashMap<PeerKey, HashMap<PeerKey, usize>>,
    tap: Option<Tap>,
}

/// every frame sent on the network once a tap is set, for checks on what crossed the wire.
pub(crate) type Tap = Arc<Mutex<Vec<Vec<u8>>>>;

/// in-process transports with deterministic frame ordering and tracked inbound handlers.
#[derive(Clone, Default)]
pub struct LoopbackNetwork(Arc<Mutex<State>>);

impl LoopbackNetwork {
    pub fn transport_for(&self, key: PeerKey) -> impl Transport + use<> {
        LoopbackTransport {
            network: self.clone(),
            key,
            count_dials: true,
        }
    }

    pub(crate) fn probe_transport_for(&self, key: PeerKey) -> impl Transport + use<> {
        LoopbackTransport {
            network: self.clone(),
            key,
            count_dials: false,
        }
    }

    pub fn is_online(&self, peer: &PeerKey) -> bool {
        !self.0.lock().unwrap().offline.contains(peer)
    }

    /// starts recording every frame sent from now on and returns the record.
    pub(crate) fn tap(&self) -> Tap {
        self.0
            .lock()
            .unwrap()
            .tap
            .get_or_insert_with(Tap::default)
            .clone()
    }

    /// going offline closes all open streams to and from the peer.
    pub fn set_online(&self, peer: &PeerKey, online: bool) {
        let mut state = self.0.lock().unwrap();
        if online {
            if state.offline.remove(peer) {
                let watchers = state.reachable.values().cloned().collect::<Vec<_>>();
                drop(state);
                for (local, notify) in watchers {
                    notify((&local != peer).then(|| peer.clone()));
                }
            }
        } else {
            state.offline.insert(peer.clone());
            state.connections.retain(|weak| {
                weak.upgrade().is_some_and(|connection| {
                    if &connection.from == peer || &connection.to == peer {
                        connection.close();
                        false
                    } else {
                        true
                    }
                })
            });
        }
    }

    /// counts attempts, including refused or unreachable dials.
    pub fn dial_count(&self, from: &PeerKey, to: &PeerKey) -> usize {
        self.0
            .lock()
            .unwrap()
            .dials
            .get(from)
            .and_then(|dials| dials.get(to))
            .copied()
            .unwrap_or(0)
    }

    pub(crate) fn dials_from(&self, from: &PeerKey) -> HashMap<PeerKey, usize> {
        self.0
            .lock()
            .unwrap()
            .dials
            .get(from)
            .cloned()
            .unwrap_or_default()
    }

    /// waits for inbound handlers, including those started by other handlers. call serially;
    /// a reader waiting for end of stream must finish or be closed before settling. fails after
    /// `SETTLE_LIMIT` of wall time, naming the handler tasks still running.
    pub async fn settle(&self) -> io::Result<()> {
        within_wall_time(SETTLE_LIMIT, self.settle_tasks())
            .await
            .unwrap_or_else(|| {
                Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    format!(
                        "loopback settle exceeded {SETTLE_LIMIT:?}; {} handler tasks unfinished",
                        self.pending_tasks()
                    ),
                ))
            })
    }

    pub(super) fn pending_tasks(&self) -> usize {
        self.0.lock().unwrap().tasks.len()
    }

    pub(super) async fn settle_tasks(&self) -> io::Result<()> {
        let mut failures = Vec::new();
        while let Some(result) = poll_fn(|cx| self.0.lock().unwrap().tasks.poll_join_next(cx)).await
        {
            match result {
                Ok(Ok(())) => {}
                Ok(Err(error)) => failures.push(error),
                Err(error) => failures.push(io::Error::other(error)),
            }
        }
        match failures.len() {
            0 => Ok(()),
            1 => Err(failures.remove(0)),
            _ => Err(io::Error::other(format!(
                "loopback stream handlers failed: {}",
                failures
                    .iter()
                    .map(ToString::to_string)
                    .collect::<Vec<_>>()
                    .join("; ")
            ))),
        }
    }
}

/// how long one settle may take; every passing scenario settles in well under a second, so
/// reaching this means a handler waits for a reply that never comes.
pub(super) const SETTLE_LIMIT: Duration = Duration::from_secs(20);

/// `None` once `limit` of wall time passed. a thread measures it because test worlds may pause
/// tokio time, which would make a tokio timer fire as soon as the runtime sits idle.
pub(super) async fn within_wall_time<F: Future>(limit: Duration, future: F) -> Option<F::Output> {
    let (expire, expired) = tokio::sync::oneshot::channel::<()>();
    let (_finished, finish) = std::sync::mpsc::channel::<()>();
    std::thread::spawn(move || {
        if finish.recv_timeout(limit) == Err(RecvTimeoutError::Timeout) {
            let _ = expire.send(());
        }
    });
    tokio::select! {
        biased;
        output = future => Some(output),
        _ = expired => None,
    }
}

struct LoopbackTransport {
    network: LoopbackNetwork,
    key: PeerKey,
    count_dials: bool,
}

#[async_trait]
impl Transport for LoopbackTransport {
    fn self_key(&self) -> &PeerKey {
        &self.key
    }

    async fn dial(&self, to: &PeerKey) -> Result<Box<dyn Stream>, DialError> {
        let mut state = self.network.0.lock().unwrap();
        if self.count_dials {
            *state
                .dials
                .entry(self.key.clone())
                .or_default()
                .entry(to.clone())
                .or_default() += 1;
        }
        if state.offline.contains(&self.key) || state.offline.contains(to) {
            return Err(DialError::new(DialErrorKind::Unreachable, None));
        }
        let handlers = state
            .handlers
            .get(to)
            .ok_or_else(|| DialError::new(DialErrorKind::Unreachable, None))?;
        let (caller, input) = mpsc::unbounded_channel();
        let (targets, receivers): (Vec<_>, Vec<_>) = handlers
            .values()
            .map(|handle| {
                let (send, recv): Inbox = mpsc::unbounded_channel();
                (send, (handle.clone(), recv))
            })
            .unzip();
        let connection = Arc::new(Connection {
            from: self.key.clone(),
            to: to.clone(),
            channels: Mutex::new(Some(Channels { caller, targets })),
            tap: state.tap.clone(),
        });
        state.connections.retain(|weak| weak.strong_count() != 0);
        state.connections.push(Arc::downgrade(&connection));
        for (handler, input) in receivers {
            let from = self.key.clone();
            let stream = Box::new(Endpoint::new(connection.clone(), input, false));
            state
                .tasks
                .spawn(async move { handler(from, stream).await });
        }
        Ok(Box::new(Endpoint::new(connection, input, true)))
    }

    fn on_stream(&self, handler: StreamHandler) -> Cancel {
        let id = {
            let mut state = self.network.0.lock().unwrap();
            let id = state.next_handler;
            state.next_handler += 1;
            state
                .handlers
                .entry(self.key.clone())
                .or_default()
                .insert(id, handler);
            id
        };
        let network = Arc::downgrade(&self.network.0);
        let key = self.key.clone();
        Cancel::new(move || {
            let Some(network) = network.upgrade() else {
                return;
            };
            let removed = {
                let mut state = network.lock().unwrap();
                let Some(handlers) = state.handlers.get_mut(&key) else {
                    return;
                };
                let removed = handlers.remove(&id);
                if handlers.is_empty() {
                    state.handlers.remove(&key);
                }
                removed
            };
            drop(removed);
        })
    }

    fn on_reachable(&self, handler: ReachableHandler) -> Cancel {
        let id = {
            let mut state = self.network.0.lock().unwrap();
            let id = state.next_handler;
            state.next_handler += 1;
            state.reachable.insert(id, (self.key.clone(), handler));
            id
        };
        let network = Arc::downgrade(&self.network.0);
        Cancel::new(move || {
            if let Some(network) = network.upgrade() {
                network.lock().unwrap().reachable.remove(&id);
            }
        })
    }
}

struct Channels {
    caller: mpsc::UnboundedSender<Vec<u8>>,
    targets: Vec<mpsc::UnboundedSender<Vec<u8>>>,
}

struct Connection {
    from: PeerKey,
    to: PeerKey,
    channels: Mutex<Option<Channels>>,
    tap: Option<Tap>,
}

impl Connection {
    fn close(&self) {
        self.channels.lock().unwrap().take();
    }
}

struct Endpoint {
    connection: Arc<Connection>,
    input: tokio::sync::Mutex<mpsc::UnboundedReceiver<Vec<u8>>>,
    is_caller: bool,
}

impl Endpoint {
    fn new(
        connection: Arc<Connection>,
        input: mpsc::UnboundedReceiver<Vec<u8>>,
        is_caller: bool,
    ) -> Self {
        Self {
            connection,
            input: input.into(),
            is_caller,
        }
    }
}

#[async_trait]
impl Stream for Endpoint {
    async fn send(&self, frame: Vec<u8>) -> io::Result<()> {
        let channels = self.connection.channels.lock().unwrap();
        let channels = channels.as_ref().ok_or_else(|| {
            io::Error::new(io::ErrorKind::BrokenPipe, "loopback stream is closed")
        })?;
        if let Some(tap) = &self.connection.tap {
            tap.lock().unwrap().push(frame.clone());
        }
        // a dropped reader no longer observes deliveries, but does not close other readers.
        if self.is_caller {
            for target in &channels.targets {
                let _ = target.send(frame.clone());
            }
        } else {
            let _ = channels.caller.send(frame);
        }
        Ok(())
    }

    async fn next_frame(&self) -> io::Result<Option<Vec<u8>>> {
        Ok(self.input.lock().await.recv().await)
    }

    fn close(&self) {
        self.connection.close();
    }
}
