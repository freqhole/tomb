use serde_json::{json, Value};
use std::sync::Arc;
use tokio::io::AsyncWriteExt;

use crate::acl::{caller::Caller, Role};
use crate::identity::PeerKey;
use crate::protocol::{
    encode_gossip_digest, serve_registered_stream, FriendzEvent, FriendzMessage, FriendzService,
    GossipDigestSidecar, RegisteredDispatchError, RegisteredRouter,
};
use crate::record::{Envelope, ExtRegistry, RecordLimits};
use crate::social::{RelayedOutcome, RelayedRequest, RequestId, UnixMillis};

async fn receive(
    frame: Vec<u8>,
    enabled: bool,
) -> (Vec<FriendzEvent>, Result<(), RegisteredDispatchError>) {
    let (service, mut events) = FriendzService::new("local", "local");
    service.set_gossip_sidecar_enabled(enabled);
    let (mut client, server) = tokio::io::duplex(8192);
    let (mut reader, mut writer) = tokio::io::split(server);
    let task = tokio::spawn(async move {
        serve_registered_stream(
            &service,
            &Caller::new("verified-peer", Role::Viewer),
            &RegisteredRouter::default(),
            &mut reader,
            &mut writer,
        )
        .await
    });
    client.write_all(&frame).await.unwrap();
    client.shutdown().await.unwrap();
    let result = tokio::time::timeout(std::time::Duration::from_secs(5), task)
        .await
        .expect("gossip transport timed out")
        .unwrap();
    let mut collected = Vec::new();
    while let Ok(event) = events.try_recv() {
        collected.push(event);
    }
    (collected, result)
}

fn frame(value: &Value) -> Vec<u8> {
    let bytes = serde_json::to_vec(value).unwrap();
    let mut frame = (bytes.len() as u32).to_be_bytes().to_vec();
    frame.extend(bytes);
    frame
}

async fn drive_context_stream(service: Arc<FriendzService>, messages: &[Value]) {
    let (mut client, server) = tokio::io::duplex(8192);
    let (mut reader, mut writer) = tokio::io::split(server);
    let task = tokio::spawn(async move {
        serve_registered_stream(
            &service,
            &Caller::new("verified-peer", Role::Viewer),
            &RegisteredRouter::default(),
            &mut reader,
            &mut writer,
        )
        .await
    });
    for message in messages {
        client.write_all(&frame(message)).await.unwrap();
    }
    client.shutdown().await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), task)
        .await
        .expect("context stream timed out")
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn gossip_context_is_scoped_to_the_stream_and_its_handshake() {
    use crate::protocol::{BrowseCapability, Capabilities};

    let (service, mut events) = FriendzService::new("local", "local");
    let service = Arc::new(service);
    service.set_gossip_stream_context_enabled(true);
    let mut capabilities = Capabilities::new(BrowseCapability::Knock);
    capabilities.features.insert("relay".into(), 1);
    capabilities.features.insert("bad".into(), 0);
    service.set_local_capabilities(capabilities).await;

    let hello = json!({"type":"hello","v":1,"nodeId":"verified-peer",
        "capabilities":{"browse":"knock","features":{"relay":2,"bad":1},
            "agent":{"name":"skein","version":"1.2.3+local"}}});
    let digest = json!({"type":"gossip-digest","v":1,"future":{"kept":true}});
    drive_context_stream(service.clone(), &[hello.clone(), digest.clone()]).await;
    assert_eq!(
        service
            .agreed_features("verified-peer")
            .await
            .unwrap()
            .supports("relay"),
        Some(1)
    );
    drive_context_stream(service.clone(), std::slice::from_ref(&digest)).await;
    let mut forged = hello.clone();
    forged["nodeId"] = json!("another-peer");
    drive_context_stream(service.clone(), &[forged.clone(), digest.clone()]).await;
    drive_context_stream(service, &[hello, forged, digest.clone()]).await;

    let mut contexts = Vec::new();
    let mut agents = Vec::new();
    while let Ok(event) = events.try_recv() {
        if let FriendzEvent::GossipDigestStream {
            from_node_id,
            agreed,
            agent,
            payload_bytes,
            sidecar,
        } = event
        {
            assert_eq!(from_node_id, "verified-peer");
            assert_eq!(payload_bytes, serde_json::to_vec(&digest).unwrap().len());
            assert_eq!(sidecar.as_value(), &digest);
            contexts.push(agreed);
            agents.push(agent);
        }
    }
    assert_eq!(contexts.len(), 4);
    let first = agents[0].as_ref().unwrap();
    assert_eq!(
        (first.name(), first.version().to_string()),
        ("skein", "1.2.3".to_string())
    );
    assert_eq!(agents[1], None);
    assert_eq!(agents[2], None);
    assert_eq!(contexts[0].as_ref().unwrap().supports("relay"), Some(1));
    assert_eq!(contexts[0].as_ref().unwrap().supports("bad"), None);
    assert_eq!(contexts[1], None);
    assert_eq!(contexts[2], None);
    assert_eq!(contexts[3], None);
}

#[tokio::test]
async fn raw_gossip_survives_transport_round_trip_after_fail_closed_filtering() {
    let original = json!({
        "type": "gossip-digest",
        "v": 1,
        "futureTop": {"values": []},
        "pendingFriendRequests": [{
            "fromNodeId": "alice", "fromUsername": "alice", "toNodeId": "bob",
            "requestedAt": "2025-01-01T00:00:00Z", "expiresAt": "2025-01-02T00:00:00Z",
            "future": {"nested": [true, null]}, "__proto__": {"retained": true}
        }],
        "friendRequestOutcomes": [
            {"fromNodeId": "alice", "resolverNodeId": "bob", "outcome": "accepted",
             "resolvedAt": "2025-01-01T00:00:00Z", "expiresAt": "2025-01-02T00:00:00Z",
             "future": {"kept": true}},
            {"fromNodeId": "alice", "resolverNodeId": "bob", "outcome": "future",
             "resolvedAt": "2025-01-01T00:00:00Z", "expiresAt": "2025-01-02T00:00:00Z"}
        ],
        "pendingKnocks": [{
            "knockId": "k", "nodeId": "alice", "message": "hello",
            "scope": {"kind": "future"}, "knockedAt": "2025-01-01T00:00:00Z"
        }]
    });
    assert!(GossipDigestSidecar::from_value(original.clone()).is_err());
    let (events, result) = receive(frame(&original), true).await;
    result.unwrap();
    assert_eq!(events.len(), 2);
    assert!(matches!(
        &events[0],
        FriendzEvent::MessageReceived { from_node_id, message }
            if from_node_id == "verified-peer"
                && matches!(message.as_ref(), FriendzMessage::Core(crate::protocol::CoreMessage::GossipDigest { .. }))
    ));
    let FriendzEvent::GossipDigestRaw {
        from_node_id,
        sidecar,
    } = &events[1]
    else {
        panic!("expected raw gossip sidecar");
    };
    assert_eq!(from_node_id, "verified-peer");
    assert_eq!(sidecar.dropped_entries(), 2);
    let mut filtered = original.clone();
    filtered["pendingKnocks"] = json!([]);
    filtered["friendRequestOutcomes"] = json!([original["friendRequestOutcomes"][0].clone()]);
    assert_eq!(sidecar.as_value(), &filtered);

    let alice = PeerKey::parse(&format!("ed25519-v1:{}", "a".repeat(64))).unwrap();
    let bob = PeerKey::parse(&format!("ed25519-v1:{}", "b".repeat(64))).unwrap();
    let resolve = |node: &str| match node {
        "alice" => Ok(alice.clone()),
        "bob" => Ok(bob.clone()),
        _ => Err("unknown node".to_owned()),
    };
    let node_id = |key: &PeerKey| {
        if key == &alice {
            Ok("alice".to_owned())
        } else if key == &bob {
            Ok("bob".to_owned())
        } else {
            Err("unknown peer".to_owned())
        }
    };
    let parse_time = |value: &str| match value {
        "2025-01-01T00:00:00Z" => UnixMillis::new(1).map_err(str::to_owned),
        "2025-01-02T00:00:00Z" => UnixMillis::new(2).map_err(str::to_owned),
        _ => Err("unknown timestamp".to_owned()),
    };
    let format_time = |value: UnixMillis| match value.get() {
        1 => Ok("2025-01-01T00:00:00Z".to_owned()),
        2 => Ok("2025-01-02T00:00:00Z".to_owned()),
        _ => Err("unknown timestamp".to_owned()),
    };
    let limits = RecordLimits::default();
    let registry = ExtRegistry::standard();
    let request_id = RequestId::new("request-1").unwrap();
    let request = RelayedRequest::from_gossip(
        &sidecar.as_value()["pendingFriendRequests"][0],
        Envelope::new("request", 1).unwrap(),
        request_id.clone(),
        resolve,
        parse_time,
        limits,
        &registry,
    )
    .unwrap();
    let outcome = RelayedOutcome::from_gossip(
        &sidecar.as_value()["friendRequestOutcomes"][0],
        Envelope::new("outcome", 1).unwrap(),
        request_id,
        resolve,
        parse_time,
        limits,
        &registry,
    )
    .unwrap();
    let mut carried = sidecar.as_value().clone();
    carried["pendingFriendRequests"][0] = request
        .to_gossip(node_id, format_time, limits, &registry)
        .unwrap();
    carried["friendRequestOutcomes"][0] = outcome
        .to_gossip(node_id, format_time, limits, &registry)
        .unwrap();
    assert_eq!(carried, filtered);
    let carried = GossipDigestSidecar::from_value(carried).unwrap();

    let (replayed, result) = receive(encode_gossip_digest(&carried).unwrap(), true).await;
    result.unwrap();
    let FriendzEvent::GossipDigestRaw { sidecar, .. } = &replayed[1] else {
        panic!("expected replayed sidecar");
    };
    assert_eq!(sidecar.dropped_entries(), 0);
    assert_eq!(sidecar.as_value(), &filtered);

    let (without_sidecar, result) = receive(frame(&filtered), false).await;
    result.unwrap();
    assert_eq!(without_sidecar.len(), 1);
}

#[tokio::test]
async fn raw_gossip_never_surfaces_an_unsupported_or_malformed_digest() {
    let future = json!({"type": "gossip-digest", "v": 2, "future": true});
    assert!(GossipDigestSidecar::from_value(future.clone()).is_err());
    let (events, result) = receive(frame(&future), true).await;
    result.unwrap();
    assert!(matches!(
        events.as_slice(),
        [FriendzEvent::Unsupported { .. }]
    ));

    let malformed = json!({
        "type": "gossip-digest",
        "friendRequestOutcomes": [{"outcome": 1}]
    });
    assert!(GossipDigestSidecar::from_value(malformed.clone()).is_err());
    let (events, result) = receive(frame(&malformed), true).await;
    assert!(result.is_err());
    assert!(events.is_empty());
}

#[cfg(feature = "iroh")]
#[tokio::test]
async fn raw_gossip_round_trips_over_iroh() {
    use std::sync::Arc;

    use iroh::endpoint::presets;
    use iroh::protocol::Router;
    use iroh::{Endpoint, RelayMode};

    use crate::protocol::{iroh_transport::loopback_addr, FriendzProtocolHandler, FRIENDZ_ALPN};

    async fn sidecar(
        events: &mut tokio::sync::mpsc::UnboundedReceiver<FriendzEvent>,
    ) -> (String, GossipDigestSidecar) {
        loop {
            if let FriendzEvent::GossipDigestRaw {
                from_node_id,
                sidecar,
            } = events.recv().await.expect("event stream closed")
            {
                return (from_node_id, sidecar);
            }
        }
    }

    tokio::time::timeout(std::time::Duration::from_secs(15), async {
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
        let (service_a, mut events_a) = FriendzService::new(endpoint_a.id().to_string(), "a");
        let (service_b, mut events_b) = FriendzService::new(endpoint_b.id().to_string(), "b");
        service_a.set_gossip_sidecar_enabled(true);
        service_b.set_gossip_sidecar_enabled(true);
        let handler_a = FriendzProtocolHandler::new(Arc::new(service_a));
        let handler_b = FriendzProtocolHandler::new(Arc::new(service_b));
        let router_a = Router::builder(endpoint_a.clone())
            .accept(FRIENDZ_ALPN, handler_a.clone())
            .spawn();
        let router_b = Router::builder(endpoint_b.clone())
            .accept(FRIENDZ_ALPN, handler_b.clone())
            .spawn();
        let raw = json!({
            "type": "gossip-digest",
            "pendingFriendRequests": [{
                "fromNodeId": "alice", "fromUsername": "alice", "toNodeId": "bob",
                "requestedAt": "2025-01-01T00:00:00Z", "expiresAt": "2025-01-02T00:00:00Z",
                "future": {"nested": [true, null]}
            }],
            "futureTop": {"preserved": []}
        });
        handler_a
            .send_gossip_digest(
                &endpoint_a,
                loopback_addr(&endpoint_b),
                &GossipDigestSidecar::from_value(raw.clone()).unwrap(),
            )
            .await
            .unwrap();
        let (from_a, received) = sidecar(&mut events_b).await;
        assert_eq!(from_a, endpoint_a.id().to_string());
        assert_eq!(received.as_value(), &raw);
        handler_b
            .send_gossip_digest(&endpoint_b, loopback_addr(&endpoint_a), &received)
            .await
            .unwrap();
        let (from_b, replayed) = sidecar(&mut events_a).await;
        assert_eq!(from_b, endpoint_b.id().to_string());
        assert_eq!(replayed.as_value(), &raw);
        router_a.shutdown().await.ok();
        router_b.shutdown().await.ok();
    })
    .await
    .expect("iroh gossip transport timed out");
}
