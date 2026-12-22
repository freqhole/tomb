//! registered message dispatch shared by framed transports and the service.

use std::error::Error;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use crate::acl::caller::Caller;
use crate::version::AgentInfo;

use super::dispatch::handle_unsupported;
use super::{FriendzEvent, FriendzResponse, FriendzService};
use crate::protocol::codec::{self, CodecError};
use crate::protocol::features::{negotiate, Agreed, Features};
use crate::protocol::{
    is_request_with_registry, CoreMessage, FriendzMessage, KindEntry, RegisteredKind,
    RegisteredMessage,
};

pub type DynamicRegisteredKind = Box<dyn RegisteredKind + Send + Sync>;
pub type RegisteredHandlerError = Box<dyn Error + Send + Sync>;

/// an app-owned handler must authorize the authenticated caller itself.
#[async_trait::async_trait]
pub trait RegisteredHandler: Send + Sync {
    async fn handle(
        &self,
        caller: &Caller,
        message: DynamicRegisteredKind,
    ) -> Result<Option<RegisteredMessage<DynamicRegisteredKind>>, RegisteredHandlerError>;
}

pub struct RegisteredRoute {
    kind: KindEntry<DynamicRegisteredKind>,
    handler: Arc<dyn RegisteredHandler>,
}

impl RegisteredRoute {
    pub fn new(
        kind: KindEntry<DynamicRegisteredKind>,
        handler: Arc<dyn RegisteredHandler>,
    ) -> Self {
        Self { kind, handler }
    }
}

/// an immutable set of additional kinds and their application handlers.
#[derive(Default)]
pub struct RegisteredRouter {
    kinds: Vec<KindEntry<DynamicRegisteredKind>>,
    routes: Vec<RegisteredRoute>,
}

impl std::fmt::Debug for RegisteredRouter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RegisteredRouter")
            .field(
                "kinds",
                &self.kinds.iter().map(|kind| kind.ty).collect::<Vec<_>>(),
            )
            .finish()
    }
}

impl RegisteredRouter {
    pub fn new(routes: Vec<RegisteredRoute>) -> Result<Self, serde_json::Error> {
        let kinds: Vec<_> = routes.iter().map(|route| route.kind).collect();
        is_request_with_registry("", &kinds)?;
        Ok(Self { kinds, routes })
    }

    pub fn kinds(&self) -> &[KindEntry<DynamicRegisteredKind>] {
        &self.kinds
    }
}

#[derive(Debug, thiserror::Error)]
pub enum RegisteredDispatchError {
    #[error("codec error: {0}")]
    Codec(#[from] CodecError),
    #[error("registered handler failed: {0}")]
    Handler(#[source] RegisteredHandlerError),
    #[error("no handler registered for message type: {0}")]
    MissingHandler(String),
}

impl FriendzService {
    /// dispatch a decoded message using the same service as shipped kinds.
    pub async fn dispatch_registered(
        &self,
        caller: &Caller,
        message: RegisteredMessage<DynamicRegisteredKind>,
        router: &RegisteredRouter,
    ) -> Result<Option<RegisteredMessage<DynamicRegisteredKind>>, RegisteredDispatchError> {
        let response = match message {
            RegisteredMessage::Registered(message) => {
                let route = router
                    .routes
                    .iter()
                    .find(|route| route.kind.ty == message.message_type())
                    .ok_or_else(|| {
                        RegisteredDispatchError::MissingHandler(message.message_type().to_owned())
                    })?;
                return route
                    .handler
                    .handle(caller, message)
                    .await
                    .map_err(RegisteredDispatchError::Handler);
            }
            RegisteredMessage::Unsupported(message) => {
                let request = router
                    .kinds
                    .iter()
                    .find(|kind| kind.ty == message.message_type)
                    .map(|kind| kind.request)
                    .unwrap_or_else(|| message.is_request());
                handle_unsupported(self, caller, &message, request).await
            }
            RegisteredMessage::Core(message) => {
                self.dispatch(caller, FriendzMessage::Core(message)).await
            }
            RegisteredMessage::AppExtension {
                message_type,
                payload,
            } => {
                self.dispatch(
                    caller,
                    FriendzMessage::AppExtension {
                        message_type,
                        payload,
                    },
                )
                .await
            }
        };
        Ok(match response {
            FriendzResponse::None => None,
            FriendzResponse::Message(FriendzMessage::Core(message)) => {
                Some(RegisteredMessage::Core(message))
            }
            FriendzResponse::Message(FriendzMessage::Unsupported(message)) => {
                Some(RegisteredMessage::Unsupported(message))
            }
            FriendzResponse::Message(FriendzMessage::AppExtension {
                message_type,
                payload,
            }) => Some(RegisteredMessage::AppExtension {
                message_type,
                payload,
            }),
        })
    }
}

/// serve framed messages using the same registry for decoding and replies.
pub async fn serve_registered_stream<R, W>(
    service: &FriendzService,
    caller: &Caller,
    router: &RegisteredRouter,
    reader: &mut R,
    writer: &mut W,
) -> Result<(), RegisteredDispatchError>
where
    R: tokio::io::AsyncRead + Unpin,
    W: tokio::io::AsyncWrite + Unpin,
{
    let mut agreed: Option<Agreed> = None;
    let mut agent: Option<AgentInfo> = None;
    loop {
        let bytes = match codec::read_raw_payload(reader).await {
            Ok(bytes) => bytes,
            Err(CodecError::StreamClosed) => return Ok(()),
            Err(error) => return Err(error.into()),
        };
        let capture_sidecar = service.gossip_sidecar_enabled.load(Ordering::Relaxed)
            || service
                .gossip_stream_context_enabled
                .load(Ordering::Relaxed);
        let (message, sidecar) = if capture_sidecar {
            codec::decode_message_with_gossip(&bytes, router.kinds())?
        } else {
            let raw = serde_json::from_slice(&bytes).map_err(CodecError::from)?;
            let message = crate::protocol::decode_with_registry(raw, router.kinds())
                .map_err(CodecError::from)?;
            (message, None)
        };
        let remote_features = match &message {
            RegisteredMessage::Core(CoreMessage::Hello {
                v,
                node_id,
                capabilities,
                ..
            }) => {
                agreed = None;
                agent = (*v == 1 && node_id == &caller.node_id)
                    .then(|| capabilities.agent.clone())
                    .flatten();
                (*v == 1 && node_id == &caller.node_id).then(|| capabilities.features.clone())
            }
            RegisteredMessage::Core(CoreMessage::HelloOk { .. }) => {
                agreed = None;
                agent = None;
                None
            }
            RegisteredMessage::Unsupported(message)
                if message.message_type == "hello" || message.message_type == "hello-ok" =>
            {
                agreed = None;
                agent = None;
                None
            }
            _ => None,
        };
        let reply = service.dispatch_registered(caller, message, router).await?;
        if let Some(sidecar) = sidecar {
            if service.gossip_sidecar_enabled.load(Ordering::Relaxed) {
                let _ = service.events.send(FriendzEvent::GossipDigestRaw {
                    from_node_id: caller.node_id.clone(),
                    sidecar: sidecar.clone(),
                });
            }
            if service
                .gossip_stream_context_enabled
                .load(Ordering::Relaxed)
            {
                let _ = service.events.send(FriendzEvent::GossipDigestStream {
                    from_node_id: caller.node_id.clone(),
                    agreed: agreed.clone(),
                    agent: agent.clone(),
                    payload_bytes: bytes.len(),
                    sidecar,
                });
            }
        }
        if let Some(reply) = reply {
            let negotiated = match (&remote_features, &reply) {
                (
                    Some(remote),
                    RegisteredMessage::Core(CoreMessage::HelloOk {
                        v: 1,
                        node_id,
                        capabilities,
                        ..
                    }),
                ) if node_id == service.local_node_id() => {
                    let local = capabilities
                        .features
                        .iter()
                        .filter(|(name, version)| {
                            !name.is_empty() && name.as_str() != "__proto__" && **version > 0
                        })
                        .map(|(name, version)| (name.clone(), *version))
                        .collect::<Features>();
                    Some(negotiate(Some(&local), Some(remote)))
                }
                _ => None,
            };
            codec::write_message_with_registry(writer, &reply, router.kinds()).await?;
            if negotiated.is_some() {
                agreed = negotiated;
            }
        }
    }
}
