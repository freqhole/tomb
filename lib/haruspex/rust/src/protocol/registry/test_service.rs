use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tokio::io::AsyncWriteExt;

use crate::acl::{caller::Caller, Role};
use crate::protocol::{
    read_message_with_registry, serve_registered_stream, write_message_with_registry,
    DynamicRegisteredKind, FriendzEvent, FriendzMessage, FriendzService, KindEntry,
    RegisteredHandler, RegisteredHandlerError, RegisteredKind, RegisteredMessage, RegisteredRoute,
    RegisteredRouter, UnsupportedMessage, UnsupportedReason,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Probe {
    v: u8,
    text: String,
    #[serde(flatten)]
    extra: Map<String, Value>,
}

impl RegisteredKind for Probe {
    fn message_type(&self) -> &str {
        "service-probe"
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}

fn decode(mut value: Value) -> Result<DynamicRegisteredKind, serde_json::Error> {
    if let Some(object) = value.as_object_mut() {
        object.remove("type");
    }
    Ok(Box::new(serde_json::from_value::<Probe>(value)?))
}

fn encode(message: &DynamicRegisteredKind) -> Result<Value, serde_json::Error> {
    let probe = message.as_any().downcast_ref::<Probe>().ok_or_else(|| {
        <serde_json::Error as serde::ser::Error>::custom("expected service-probe")
    })?;
    let mut value = serde_json::to_value(probe)?;
    value["type"] = json!("service-probe");
    Ok(value)
}

const ENTRY: KindEntry<DynamicRegisteredKind> =
    KindEntry::new("service-probe", true, 1, decode, encode);

struct Handler;

struct Deny;

#[async_trait::async_trait]
impl RegisteredHandler for Deny {
    async fn handle(
        &self,
        caller: &Caller,
        _message: DynamicRegisteredKind,
    ) -> Result<Option<RegisteredMessage<DynamicRegisteredKind>>, RegisteredHandlerError> {
        assert_eq!(caller.node_id, "unauthorized-peer");
        Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "not authorized").into())
    }
}

#[async_trait::async_trait]
impl RegisteredHandler for Handler {
    async fn handle(
        &self,
        caller: &Caller,
        message: DynamicRegisteredKind,
    ) -> Result<Option<RegisteredMessage<DynamicRegisteredKind>>, RegisteredHandlerError> {
        let mut probe = message.as_any().downcast_ref::<Probe>().unwrap().clone();
        probe.text = format!("{}:{}", caller.node_id, probe.text);
        Ok(Some(RegisteredMessage::Registered(Box::new(probe))))
    }
}

#[tokio::test]
async fn registered_transport_rejects_unauthorized_handler_without_fallback() {
    let router = RegisteredRouter::new(vec![RegisteredRoute::new(ENTRY, Arc::new(Deny))]).unwrap();
    let (service, mut events) = FriendzService::new("local", "local");
    let (client, server) = tokio::io::duplex(8192);
    let (mut client_read, mut client_write) = tokio::io::split(client);
    let (mut server_read, mut server_write) = tokio::io::split(server);
    let probe = RegisteredMessage::Registered(Box::new(Probe {
        v: 1,
        text: "hello".to_owned(),
        extra: Map::new(),
    }) as DynamicRegisteredKind);
    write_message_with_registry(&mut client_write, &probe, router.kinds())
        .await
        .unwrap();
    let result = serve_registered_stream(
        &service,
        &Caller::new("unauthorized-peer", Role::Viewer),
        &router,
        &mut server_read,
        &mut server_write,
    )
    .await;
    assert!(matches!(
        result,
        Err(crate::protocol::RegisteredDispatchError::Handler(_))
    ));
    assert!(events.try_recv().is_err());
    drop(server_read);
    drop(server_write);
    assert!(matches!(
        read_message_with_registry(&mut client_read, router.kinds()).await,
        Err(crate::protocol::CodecError::StreamClosed)
    ));
}

#[tokio::test]
async fn registered_kind_reaches_handler_through_transport_stream() {
    tokio::time::timeout(std::time::Duration::from_secs(5), exercise_stream())
        .await
        .expect("registered stream test timed out");
}

async fn exercise_stream() {
    let router = Arc::new(
        RegisteredRouter::new(vec![RegisteredRoute::new(ENTRY, Arc::new(Handler))]).unwrap(),
    );
    assert!(RegisteredRouter::new(vec![
        RegisteredRoute::new(ENTRY, Arc::new(Handler)),
        RegisteredRoute::new(ENTRY, Arc::new(Handler)),
    ])
    .is_err());
    let (service, mut events) = FriendzService::new("local", "local");
    let service = Arc::new(service);
    let (client, server) = tokio::io::duplex(8192);
    let (mut client_read, mut client_write) = tokio::io::split(client);
    let (mut server_read, mut server_write) = tokio::io::split(server);
    let server_router = Arc::clone(&router);
    let server_service = Arc::clone(&service);
    let task = tokio::spawn(async move {
        serve_registered_stream(
            &server_service,
            &Caller::new("authenticated-peer", Role::Viewer),
            &server_router,
            &mut server_read,
            &mut server_write,
        )
        .await
    });

    let probe = RegisteredMessage::Registered(Box::new(Probe {
        v: 1,
        text: "hello".to_owned(),
        extra: Map::from_iter([("future".to_owned(), json!({"nested": [1, 2]}))]),
    }) as DynamicRegisteredKind);
    write_message_with_registry(&mut client_write, &probe, router.kinds())
        .await
        .unwrap();
    let reply = read_message_with_registry(&mut client_read, router.kinds())
        .await
        .unwrap();
    let RegisteredMessage::Registered(reply) = reply else {
        panic!("expected registered reply");
    };
    let reply = reply.as_any().downcast_ref::<Probe>().unwrap();
    assert_eq!(reply.text, "authenticated-peer:hello");
    assert_eq!(reply.extra["future"], json!({"nested": [1, 2]}));

    let future = RegisteredMessage::Unsupported(UnsupportedMessage::new(
        "service-probe".to_owned(),
        UnsupportedReason::Version { v: 2 },
        json!({"type": "service-probe", "v": 2, "text": "future", "unknown": true}),
    ));
    write_message_with_registry(&mut client_write, &future, router.kinds())
        .await
        .unwrap();
    let reply = read_message_with_registry(&mut client_read, router.kinds())
        .await
        .unwrap();
    assert!(matches!(
        reply,
        RegisteredMessage::Core(crate::protocol::CoreMessage::Error { ref code, .. })
            if code == "unsupported"
    ));
    assert_eq!(service.unsupported_count(), 1);
    assert!(matches!(
        events.recv().await,
        Some(FriendzEvent::Unsupported { .. })
    ));

    let raw = json!({"type":"app:future", "unknown":{"nested":true}});
    let extension = RegisteredMessage::AppExtension {
        message_type: "app:future".to_owned(),
        payload: raw.clone(),
    };
    write_message_with_registry(&mut client_write, &extension, router.kinds())
        .await
        .unwrap();
    let Some(FriendzEvent::MessageReceived { message, .. }) = events.recv().await else {
        panic!("expected app extension event");
    };
    assert!(matches!(
        *message,
        FriendzMessage::AppExtension { payload, .. } if payload == raw
    ));

    let core = RegisteredMessage::Core(crate::protocol::CoreMessage::ProfileRequest { v: 1 });
    write_message_with_registry(&mut client_write, &core, router.kinds())
        .await
        .unwrap();
    assert!(matches!(
        events.recv().await,
        Some(FriendzEvent::MessageReceived { from_node_id, message })
            if from_node_id == "authenticated-peer"
                && matches!(message.as_ref(), FriendzMessage::Core(crate::protocol::CoreMessage::ProfileRequest { .. }))
    ));

    client_write.shutdown().await.unwrap();
    task.await.unwrap().unwrap();
}

#[cfg(feature = "iroh")]
#[tokio::test]
async fn registered_kind_reaches_handler_over_iroh() {
    use iroh::endpoint::presets;
    use iroh::protocol::Router;
    use iroh::{Endpoint, RelayMode};

    use crate::protocol::{iroh_transport::loopback_addr, FriendzProtocolHandler, FRIENDZ_ALPN};

    struct Observe {
        events: tokio::sync::mpsc::UnboundedSender<(String, Value, bool)>,
        authorized_peer: String,
    }

    #[async_trait::async_trait]
    impl RegisteredHandler for Observe {
        async fn handle(
            &self,
            caller: &Caller,
            message: DynamicRegisteredKind,
        ) -> Result<Option<RegisteredMessage<DynamicRegisteredKind>>, RegisteredHandlerError>
        {
            let probe = message.as_any().downcast_ref::<Probe>().unwrap();
            let authorized = caller.node_id == self.authorized_peer;
            let _ = self.events.send((
                caller.node_id.clone(),
                probe.extra["future"].clone(),
                authorized,
            ));
            if !authorized {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "not authorized",
                )
                .into());
            }
            Ok(None)
        }
    }

    tokio::time::timeout(std::time::Duration::from_secs(30), async {
        let endpoint_a = Endpoint::builder(presets::Minimal)
            .relay_mode(RelayMode::Disabled)
            .bind()
            .await
            .unwrap();
        let endpoint_b = Endpoint::builder(presets::Minimal)
            .relay_mode(RelayMode::Disabled)
            .bind()
            .await
            .unwrap();
        let endpoint_c = Endpoint::builder(presets::Minimal)
            .relay_mode(RelayMode::Disabled)
            .bind()
            .await
            .unwrap();
        let (seen_tx, mut seen_rx) = tokio::sync::mpsc::unbounded_channel();
        let routes = Arc::new(
            RegisteredRouter::new(vec![RegisteredRoute::new(
                ENTRY,
                Arc::new(Observe {
                    events: seen_tx,
                    authorized_peer: endpoint_a.id().to_string(),
                }),
            )])
            .unwrap(),
        );
        let (service_a, _events_a) = FriendzService::new(endpoint_a.id().to_string(), "a");
        let (service_b, mut events_b) = FriendzService::new(endpoint_b.id().to_string(), "b");
        let sender =
            FriendzProtocolHandler::new(Arc::new(service_a)).with_registered_router(routes.clone());
        let receiver =
            FriendzProtocolHandler::new(Arc::new(service_b)).with_registered_router(routes);
        let router = Router::builder(endpoint_b.clone())
            .accept(FRIENDZ_ALPN, receiver)
            .spawn();
        let probe = RegisteredMessage::Registered(Box::new(Probe {
            v: 1,
            text: "hello".to_owned(),
            extra: Map::from_iter([("future".to_owned(), json!({"retained": []}))]),
        }) as DynamicRegisteredKind);
        sender
            .send_registered_message(&endpoint_a, loopback_addr(&endpoint_b), &probe)
            .await
            .unwrap();
        assert_eq!(
            seen_rx.recv().await.unwrap(),
            (endpoint_a.id().to_string(), json!({"retained": []}), true)
        );
        sender
            .send_registered_message(&endpoint_c, loopback_addr(&endpoint_b), &probe)
            .await
            .unwrap();
        assert_eq!(
            seen_rx.recv().await.unwrap(),
            (endpoint_c.id().to_string(), json!({"retained": []}), false)
        );
        assert!(events_b.try_recv().is_err());
        router.shutdown().await.ok();
    })
    .await
    .expect("iroh registered dispatch timed out");
}
