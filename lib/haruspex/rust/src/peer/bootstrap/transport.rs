use std::{
    io,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};

use ::iroh::{
    address_lookup::{PkarrPublisher, PkarrResolver},
    endpoint::{presets, Builder as EndpointBuilder},
    Endpoint, RelayMode, RelayUrl, SecretKey,
};
use async_trait::async_trait;

use crate::{
    identity::PeerKey,
    peer::{
        IrohTransport, ReachableHandler, StatusHandler, Stream, StreamHandler, Transport,
        TransportStatus,
    },
};

use super::BootstrapOptions;

const N0_DEFAULT_RELAY_URLS: &[&str] = &[
    "https://use1-1.relay.n0.iroh.link/",
    "https://usw1-1.relay.n0.iroh.link/",
    "https://euc1-1.relay.n0.iroh.link/",
    "https://aps1-1.relay.n0.iroh.link/",
];

#[derive(Clone, Default)]
pub(super) struct IrohEndpointOptions {
    pub(super) relays: Option<Vec<RelayUrl>>,
    pub(super) discovery: Option<Arc<dyn Fn(EndpointBuilder) -> EndpointBuilder + Send + Sync>>,
}

impl From<&BootstrapOptions> for IrohEndpointOptions {
    fn from(options: &BootstrapOptions) -> Self {
        Self {
            relays: options.relays.clone(),
            discovery: options.discovery.clone(),
        }
    }
}

pub(super) fn endpoint_builder(options: &IrohEndpointOptions, key: &[u8; 32]) -> EndpointBuilder {
    let relays = options.relays.clone().unwrap_or_else(|| {
        N0_DEFAULT_RELAY_URLS
            .iter()
            .map(|url| url.parse().expect("n0 relay url is valid"))
            .collect()
    });
    let builder = Endpoint::builder(presets::Minimal)
        .secret_key(SecretKey::from_bytes(key))
        .relay_mode(RelayMode::custom(relays));
    let builder = match &options.discovery {
        None => builder
            .address_lookup(PkarrPublisher::n0_dns())
            .address_lookup(PkarrResolver::n0_dns()),
        Some(discovery) => discovery(builder),
    };
    #[cfg(feature = "augur")]
    let builder = builder.address_lookup(crate::augur::builder());
    builder
}

struct DeferredIrohState {
    transport: Option<Arc<dyn Transport>>,
    stream: Option<(Arc<AtomicBool>, StreamHandler)>,
    reachable: Option<(Arc<AtomicBool>, ReachableHandler)>,
    listeners: Vec<StatusHandler>,
    status: TransportStatus,
    stopped: bool,
}

pub(super) struct DeferredIrohTransport {
    self_key: PeerKey,
    key: [u8; 32],
    endpoint_options: IrohEndpointOptions,
    state: Mutex<DeferredIrohState>,
    started: AtomicBool,
}

impl DeferredIrohTransport {
    pub(super) fn new(
        key: [u8; 32],
        self_key: PeerKey,
        endpoint_options: IrohEndpointOptions,
    ) -> Self {
        Self {
            self_key,
            key,
            endpoint_options,
            state: Mutex::new(DeferredIrohState {
                transport: None,
                stream: None,
                reachable: None,
                listeners: Vec::new(),
                status: TransportStatus::Connecting,
                stopped: false,
            }),
            started: AtomicBool::default(),
        }
    }

    fn publish_status(&self, status: TransportStatus) {
        let listeners = {
            let mut state = self.state.lock().unwrap();
            if state.stopped && status != TransportStatus::Offline {
                return;
            }
            if state.status == status {
                return;
            }
            state.status = status;
            state.listeners.clone()
        };
        for listener in listeners {
            listener(status);
        }
    }
}

#[async_trait]
impl Transport for DeferredIrohTransport {
    fn self_key(&self) -> &PeerKey {
        &self.self_key
    }

    async fn dial(&self, to: &PeerKey) -> Result<Box<dyn Stream>, crate::peer::DialError> {
        self.dial_for_identity(to, to).await
    }

    async fn dial_for_identity(
        &self,
        to: &PeerKey,
        identity: &PeerKey,
    ) -> Result<Box<dyn Stream>, crate::peer::DialError> {
        let transport = self.state.lock().unwrap().transport.clone();
        match transport {
            Some(transport) => transport.dial_for_identity(to, identity).await,
            None => Err(crate::peer::DialError::new(
                crate::peer::DialErrorKind::Unreachable,
                Some("transport is connecting".to_owned()),
            )),
        }
    }

    async fn start(&self) -> io::Result<()> {
        if self.started.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        if self.state.lock().unwrap().stopped {
            return Ok(());
        }
        let result = async {
            let endpoint = endpoint_builder(&self.endpoint_options, &self.key)
                .bind()
                .await
                .map_err(io::Error::other)?;
            let transport: Arc<dyn Transport> = Arc::new(
                IrohTransport::new(endpoint, self.self_key.clone(), None)
                    .map_err(io::Error::other)?,
            );
            let (stream, reachable, stopped) = {
                let mut state = self.state.lock().unwrap();
                if state.stopped {
                    (None, None, true)
                } else {
                    state.transport = Some(transport.clone());
                    (state.stream.take(), state.reachable.take(), false)
                }
            };
            if stopped {
                return transport.shutdown().await;
            }
            if let Some((active, handler)) = stream {
                let _ = transport.on_stream(guarded_stream(active, handler));
            }
            if let Some((active, handler)) = reachable {
                let _ = transport.on_reachable(guarded_reachable(active, handler));
            }
            self.publish_status(TransportStatus::Online);
            Ok(())
        }
        .await;
        if result.is_err() {
            self.publish_status(TransportStatus::Offline);
        }
        result
    }

    fn status(&self) -> TransportStatus {
        self.state.lock().unwrap().status
    }

    fn subscribe_status(&self, handler: StatusHandler) -> crate::peer::Cancel {
        let status = {
            let mut state = self.state.lock().unwrap();
            if state.stopped {
                Some(state.status)
            } else {
                state.listeners.push(handler.clone());
                None
            }
        };
        if let Some(status) = status {
            handler(status);
        }
        crate::peer::Cancel::new(|| {})
    }

    fn on_stream(&self, handler: StreamHandler) -> crate::peer::Cancel {
        let active = Arc::new(AtomicBool::new(true));
        let transport = {
            let mut state = self.state.lock().unwrap();
            if state.stopped {
                None
            } else if let Some(transport) = &state.transport {
                Some(transport.clone())
            } else {
                state.stream = Some((active.clone(), handler.clone()));
                None
            }
        };
        if let Some(transport) = transport {
            let _ = transport.on_stream(guarded_stream(active.clone(), handler));
        }
        crate::peer::Cancel::new(move || active.store(false, Ordering::Release))
    }

    fn on_reachable(&self, handler: ReachableHandler) -> crate::peer::Cancel {
        let active = Arc::new(AtomicBool::new(true));
        let transport = {
            let mut state = self.state.lock().unwrap();
            if state.stopped {
                None
            } else if let Some(transport) = &state.transport {
                Some(transport.clone())
            } else {
                state.reachable = Some((active.clone(), handler.clone()));
                None
            }
        };
        if let Some(transport) = transport {
            let _ = transport.on_reachable(guarded_reachable(active.clone(), handler));
        }
        crate::peer::Cancel::new(move || active.store(false, Ordering::Release))
    }

    async fn shutdown(&self) -> io::Result<()> {
        let transport = {
            let mut state = self.state.lock().unwrap();
            state.stopped = true;
            state.transport.clone()
        };
        self.publish_status(TransportStatus::Offline);
        {
            let mut state = self.state.lock().unwrap();
            state.stream = None;
            state.reachable = None;
            state.listeners.clear();
        }
        if let Some(transport) = transport {
            transport.shutdown().await
        } else {
            Ok(())
        }
    }
}

fn guarded_stream(active: Arc<AtomicBool>, handler: StreamHandler) -> StreamHandler {
    Arc::new(move |from, stream| {
        if active.load(Ordering::Acquire) {
            handler(from, stream)
        } else {
            stream.close();
            Box::pin(async { Ok(()) })
        }
    })
}

fn guarded_reachable(active: Arc<AtomicBool>, handler: ReachableHandler) -> ReachableHandler {
    Arc::new(move |target| {
        if active.load(Ordering::Acquire) {
            handler(target);
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::Ed25519Signer;

    #[tokio::test]
    async fn deferred_transport_does_not_bind_after_shutdown() {
        let signer = Ed25519Signer::from_seed(&[7; 32]);
        let transport = DeferredIrohTransport::new(
            [7; 32],
            signer.key().clone(),
            IrohEndpointOptions::default(),
        );

        transport.shutdown().await.unwrap();
        transport.start().await.unwrap();

        assert_eq!(transport.status(), TransportStatus::Offline);
        assert!(transport.state.lock().unwrap().transport.is_none());
    }
}
