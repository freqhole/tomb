use std::{
    collections::HashMap,
    net::Ipv4Addr,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
};

use iroh::endpoint::presets;
use iroh::{Endpoint, EndpointAddr, RelayMode, SecretKey};

use crate::{
    acl::sqlite::SqliteGrantStore,
    friend::FriendStatus,
    identity::{foundation::KeyScheme, sqlite::SqliteIdentityStore, Ed25519Signer, PeerKey},
    peer::{
        load_or_create_key, DialErrorKind, IrohAddressBook, IrohTransport, PeerBridge, PeerCore,
        PeerOptions, Transport, PEER_CORE_APP,
    },
    protocol::{
        iroh_transport::loopback_addr as direct_addr, BrowseCapability, Capabilities, CoreMessage,
        FriendzMessage,
    },
    record::{Envelope, Enveloped},
    social::{
        AppGrantBody, DeltaOperation, MemorySocialStore, Reachability, RequestId, Scope,
        ScopedVerb, SenderProfile, SocialDelta, SocialPolicy, SocialRecord, SocialStore, Verb,
    },
    sqlite::admin::SqliteAdminAuthority,
    testing::peer::{ManualClock, SeqIds},
};

#[path = "iroh_transport_tests/linked_hosted_apps_tests.rs"]
mod linked_hosted_apps;

#[derive(Default)]
struct TestAddressBook(HashMap<PeerKey, EndpointAddr>);

impl IrohAddressBook for TestAddressBook {
    fn resolve(&self, peer: &PeerKey) -> Option<EndpointAddr> {
        self.0.get(peer).cloned()
    }
}

#[derive(Debug)]
struct CountingEcho(Arc<AtomicUsize>);

impl iroh::protocol::ProtocolHandler for CountingEcho {
    async fn accept(
        &self,
        connection: iroh::endpoint::Connection,
    ) -> Result<(), iroh::protocol::AcceptError> {
        self.0.fetch_add(1, Ordering::SeqCst);
        while let Ok((mut send, mut recv)) = connection.accept_bi().await {
            let payload = crate::protocol::codec::read_raw_payload(&mut recv)
                .await
                .map_err(std::io::Error::other)?;
            let message: FriendzMessage =
                serde_json::from_slice(&payload).map_err(std::io::Error::other)?;
            if let FriendzMessage::Core(CoreMessage::Hello {
                username: Some(name),
                ..
            }) = &message
            {
                if name == "silent" {
                    let _ = connection.closed().await;
                    return Ok(());
                }
                if name == "eof" {
                    send.finish()?;
                    continue;
                }
            }
            send.write_all(
                &crate::protocol::codec::encode_message(&message).map_err(std::io::Error::other)?,
            )
            .await
            .map_err(std::io::Error::other)?;
            send.finish()?;
        }
        Ok(())
    }
}

#[test]
fn bare_key_dial_also_tries_own_iroh_relay() {
    let id = SecretKey::from_bytes(&[41; 32]).public();
    let own: iroh::RelayUrl = "https://relay.example.test".parse().unwrap();
    let bare = super::with_own_relays(EndpointAddr::from(id), [own.clone()]);
    assert_eq!(bare.relay_urls().collect::<Vec<_>>(), vec![&own]);

    let hinted = EndpointAddr::from(id).with_ip_addr((Ipv4Addr::LOCALHOST, 4242).into());
    assert_eq!(super::with_own_relays(hinted.clone(), [own]), hinted);
}

#[tokio::test]
async fn repeated_exchanges_reuse_one_connection() {
    let signer = Ed25519Signer::from_seed(&[38; 32]);
    let friend = Ed25519Signer::from_seed(&[41; 32]);
    let sender = endpoint(&[37; 32]).await;
    let receiver = endpoint(&[38; 32]).await;
    let mut book = TestAddressBook::default();
    book.0.insert(signer.key().clone(), direct_addr(&receiver));
    let accepted = Arc::new(AtomicUsize::new(0));
    let router = iroh::protocol::Router::builder(receiver.clone())
        .accept(super::HARUSPEX_ALPN, CountingEcho(accepted.clone()))
        .spawn();
    let transport = IrohTransport::new(
        sender.clone(),
        Ed25519Signer::from_seed(&[37; 32]).key().clone(),
        Some(Arc::new(book)),
    )
    .unwrap();
    let frame = |username| {
        serde_json::to_vec(&FriendzMessage::Core(CoreMessage::Hello {
            v: 1,
            node_id: transport.self_key().canonical_text().unwrap(),
            username,
            avatar_blob_id: None,
            capabilities: Capabilities::new(BrowseCapability::Knock),
        }))
        .unwrap()
    };
    let ordinary = transport
        .dial_for_identity(signer.key(), friend.key())
        .await
        .unwrap();
    ordinary.send(frame(Some("eof".into()))).await.unwrap();
    assert!(
        tokio::time::timeout(Duration::from_secs(2), ordinary.next_frame())
            .await
            .unwrap()
            .unwrap()
            .is_none()
    );
    ordinary.close();
    for _ in 0..3 {
        let stream = transport
            .dial_for_identity(signer.key(), friend.key())
            .await
            .unwrap();
        stream.send(frame(None)).await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), stream.next_frame())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        stream.close();
    }
    assert_eq!(accepted.load(Ordering::SeqCst), 1);
    assert_eq!(
        transport
            .connection_meter
            .lock()
            .unwrap()
            .counts
            .get(friend.key()),
        Some(&1)
    );
    let stale = transport.dial(signer.key()).await.unwrap();
    stale.send(frame(Some("silent".into()))).await.unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(100), stale.next_frame())
            .await
            .is_err()
    );
    stale.close_stale();
    let stream = transport
        .dial_for_identity(signer.key(), friend.key())
        .await
        .unwrap();
    stale.close_stale();
    stream.send(frame(None)).await.unwrap();
    tokio::time::timeout(Duration::from_secs(2), stream.next_frame())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    stream.close();
    assert_eq!(accepted.load(Ordering::SeqCst), 2);
    assert_eq!(
        transport
            .connection_meter
            .lock()
            .unwrap()
            .counts
            .get(friend.key()),
        Some(&2)
    );
    transport.shutdown().await.unwrap();
    assert_eq!(
        transport.dial(signer.key()).await.err().unwrap().kind,
        DialErrorKind::Refused
    );
    router.shutdown().await.unwrap();
    receiver.close().await;
}

#[tokio::test]
async fn stalled_peers_do_not_block_reachable_peer_and_saturation_is_busy() {
    let receiver = endpoint(&[45; 32]).await;
    let sender = endpoint(&[46; 32]).await;
    let remote = Ed25519Signer::from_seed(&[45; 32]);
    let blackhole = std::net::UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let mut book = TestAddressBook::default();
    book.0.insert(remote.key().clone(), direct_addr(&receiver));
    let stalled: Vec<_> = (50..54)
        .map(|seed| Ed25519Signer::from_seed(&[seed; 32]))
        .collect();
    for peer in &stalled {
        let id = super::node_id_from_peer_key(peer.key()).unwrap();
        book.0.insert(
            peer.key().clone(),
            EndpointAddr::new(id).with_ip_addr(blackhole.local_addr().unwrap()),
        );
    }
    let router = iroh::protocol::Router::builder(receiver.clone())
        .accept(
            super::HARUSPEX_ALPN,
            CountingEcho(Arc::new(AtomicUsize::new(0))),
        )
        .spawn();
    let transport = Arc::new(
        IrohTransport::new(
            sender.clone(),
            Ed25519Signer::from_seed(&[46; 32]).key().clone(),
            Some(Arc::new(book)),
        )
        .unwrap(),
    );
    let mut attempts = tokio::task::JoinSet::new();
    for peer in &stalled {
        let transport = transport.clone();
        let key = peer.key().clone();
        attempts.spawn(async move { transport.dial(&key).await });
    }
    tokio::time::timeout(Duration::from_secs(2), async {
        while transport.connection_meter.lock().unwrap().pending.len() != 4 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("four connection attempts should be pending");
    let stream = tokio::time::timeout(Duration::from_secs(2), transport.dial(remote.key()))
        .await
        .expect("reachable peer must not wait for stalled attempts")
        .unwrap();
    stream.close();
    attempts.abort_all();
    while attempts.join_next().await.is_some() {}
    transport.shutdown().await.unwrap();
    router.shutdown().await.unwrap();
    receiver.close().await;

    let sender = endpoint(&[47; 32]).await;
    let mut book = TestAddressBook::default();
    for peer in &stalled {
        let id = super::node_id_from_peer_key(peer.key()).unwrap();
        book.0.insert(
            peer.key().clone(),
            EndpointAddr::new(id).with_ip_addr(blackhole.local_addr().unwrap()),
        );
    }
    let transport = Arc::new(
        IrohTransport::new(
            sender.clone(),
            Ed25519Signer::from_seed(&[47; 32]).key().clone(),
            Some(Arc::new(book)),
        )
        .unwrap(),
    );
    let mut options = iroh_util::connection_pool::Options::default();
    options.max_pending_connections = 4;
    *transport.pool.lock().unwrap() = Some(iroh_util::connection_pool::ConnectionPool::new(
        sender,
        super::HARUSPEX_ALPN,
        options,
    ));
    let mut attempts = tokio::task::JoinSet::new();
    for peer in &stalled {
        let transport = transport.clone();
        let key = peer.key().clone();
        attempts.spawn(async move { transport.dial(&key).await });
    }
    tokio::time::timeout(Duration::from_secs(2), async {
        while transport.connection_meter.lock().unwrap().pending.len() != 4 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("four connection attempts should be pending");
    assert_eq!(
        transport.dial(remote.key()).await.err().unwrap().kind,
        DialErrorKind::Busy
    );
    attempts.abort_all();
    while attempts.join_next().await.is_some() {}
    transport.shutdown().await.unwrap();
}

#[tokio::test]
#[ignore = "requires IROH_TEST_RELAY to name an accessible test relay"]
async fn pooled_dial_uses_relay_only_address_hint() {
    let relay_url: iroh::RelayUrl = std::env::var("IROH_TEST_RELAY")
        .expect("set IROH_TEST_RELAY to an accessible test relay")
        .parse()
        .unwrap();
    let relay_mode = RelayMode::Custom(iroh::RelayMap::from(relay_url.clone()));
    let sender = Endpoint::builder(presets::Minimal)
        .secret_key(SecretKey::from_bytes(&[39; 32]))
        .relay_mode(relay_mode.clone())
        .clear_ip_transports()
        .bind()
        .await
        .unwrap();
    let receiver = Endpoint::builder(presets::Minimal)
        .secret_key(SecretKey::from_bytes(&[40; 32]))
        .relay_mode(relay_mode)
        .clear_ip_transports()
        .bind()
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(10), async {
        tokio::join!(sender.online(), receiver.online());
    })
    .await
    .expect("test endpoints should connect to their relay");

    let remote = Ed25519Signer::from_seed(&[40; 32]);
    let mut book = TestAddressBook::default();
    book.0.insert(
        remote.key().clone(),
        EndpointAddr::new(receiver.id()).with_relay_url(relay_url),
    );
    let accepted = Arc::new(AtomicUsize::new(0));
    let router = iroh::protocol::Router::builder(receiver.clone())
        .accept(super::HARUSPEX_ALPN, CountingEcho(accepted.clone()))
        .spawn();
    let transport = IrohTransport::new(
        sender,
        Ed25519Signer::from_seed(&[39; 32]).key().clone(),
        Some(Arc::new(book)),
    )
    .unwrap();
    let stream = transport.dial(remote.key()).await.unwrap();
    let frame = serde_json::to_vec(&FriendzMessage::Core(CoreMessage::Hello {
        v: 1,
        node_id: transport.self_key().canonical_text().unwrap(),
        username: None,
        avatar_blob_id: None,
        capabilities: Capabilities::new(BrowseCapability::Knock),
    }))
    .unwrap();
    stream.send(frame).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), stream.next_frame())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(accepted.load(Ordering::SeqCst), 1);
    stream.close();
    transport.shutdown().await.unwrap();
    router.shutdown().await.unwrap();
    receiver.close().await;
}

#[test]
fn load_or_create_key_round_trips_and_is_private() {
    let dir = std::env::current_dir()
        .unwrap()
        .join("target")
        .join(format!("hello-cli-key-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let key = load_or_create_key(&dir).unwrap();
    assert_eq!(load_or_create_key(&dir).unwrap(), key);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(dir.join("iroh-secret-key"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }
    std::fs::remove_dir_all(dir).unwrap();
}

async fn endpoint(secret_key: &[u8; 32]) -> Endpoint {
    Endpoint::builder(presets::Minimal)
        .relay_mode(RelayMode::Disabled)
        .secret_key(SecretKey::from_bytes(secret_key))
        .bind()
        .await
        .unwrap()
}

async fn social_store(owner: &PeerKey) -> Arc<MemorySocialStore> {
    let store = Arc::new(MemorySocialStore::new(owner.clone()).unwrap());
    let grant = Enveloped::new(
        Envelope::new("peer-core-friends-grant", 1).unwrap(),
        AppGrantBody::new(
            PEER_CORE_APP,
            [Verb::Read, Verb::Write]
                .into_iter()
                .map(|verb| {
                    ScopedVerb::new(
                        Scope::Dataset {
                            name: "friends".to_owned(),
                        },
                        verb,
                    )
                })
                .collect(),
            1,
            None,
        ),
    )
    .unwrap();
    let mut tx = store.begin().await.unwrap();
    tx.apply(SocialDelta {
        operations: vec![
            DeltaOperation::Upsert {
                record: SocialRecord::AppGrant(grant),
            },
            DeltaOperation::Upsert {
                record: SocialRecord::SocialPolicy(SocialPolicy::default()),
            },
        ],
        ..SocialDelta::default()
    })
    .await
    .unwrap();
    tx.commit().await.unwrap();
    store
}

fn peer(
    key: &PeerKey,
    name: &str,
    store: Arc<dyn SocialStore>,
    transport: Arc<IrohTransport>,
    signer: Arc<Ed25519Signer>,
) -> PeerCore {
    let mut options = PeerOptions::new(
        SenderProfile {
            name: name.to_owned(),
            bio: None,
            avatar: None,
            accent: None,
        },
        store,
        transport,
        signer,
        Arc::new(ManualClock::default()),
        Arc::new(SeqIds::new(name)),
    );
    options.reachability = Reachability::Open;
    assert_eq!(options.signer.key(), key);
    PeerCore::open(options).unwrap()
}

async fn send_hello(transport: &IrohTransport, from: &PeerKey, to: &PeerKey) {
    let stream = transport.dial(to).await.unwrap();
    stream
        .send(
            serde_json::to_vec(&FriendzMessage::Core(CoreMessage::Hello {
                v: 1,
                node_id: from.canonical_text().unwrap(),
                username: None,
                avatar_blob_id: None,
                capabilities: Capabilities::new(BrowseCapability::Knock),
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    let reply = tokio::time::timeout(Duration::from_secs(5), stream.next_frame())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let FriendzMessage::Core(CoreMessage::HelloOk { node_id, .. }) =
        serde_json::from_slice(&reply).unwrap()
    else {
        panic!("expected hello-ok");
    };
    assert_eq!(node_id, to.canonical_text().unwrap());
    stream.close();
}

#[tokio::test]
async fn one_connection_serves_multiple_streams() {
    let signer = Ed25519Signer::from_seed(&[32; 32]);
    let sender = endpoint(&[31; 32]).await;
    let receiver = endpoint(&[32; 32]).await;
    let address = direct_addr(&receiver);
    let transport = IrohTransport::new(receiver, signer.key().clone(), None).unwrap();
    let (delivered, mut received) = tokio::sync::mpsc::unbounded_channel();
    let _registration = transport.on_stream(Arc::new(move |_, stream| {
        let delivered = delivered.clone();
        Box::pin(async move {
            if stream.next_frame().await?.is_some() {
                delivered.send(()).unwrap();
            }
            stream.close();
            Ok(())
        })
    }));
    let connection = sender.connect(address, super::HARUSPEX_ALPN).await.unwrap();
    let message = FriendzMessage::Core(CoreMessage::Hello {
        v: 1,
        node_id: Ed25519Signer::from_seed(&[31; 32])
            .key()
            .canonical_text()
            .unwrap(),
        username: None,
        avatar_blob_id: None,
        capabilities: Capabilities::new(BrowseCapability::Knock),
    });
    let frame = crate::protocol::codec::encode_message(&message).unwrap();

    for _ in 0..2 {
        let (mut send, _recv) = connection.open_bi().await.unwrap();
        send.write_all(&frame).await.unwrap();
        send.finish().unwrap();
        tokio::time::timeout(Duration::from_secs(2), received.recv())
            .await
            .expect("each stream should be delivered")
            .unwrap();
    }

    connection.close(0u32.into(), b"done");
    transport.shutdown().await.unwrap();
    sender.close().await;
}

#[tokio::test]
async fn excess_streams_are_refused_and_connection_close_stops_handlers() {
    let signer = Ed25519Signer::from_seed(&[34; 32]);
    let sender = endpoint(&[33; 32]).await;
    let receiver = endpoint(&[34; 32]).await;
    let address = direct_addr(&receiver);
    let transport = IrohTransport::new(receiver, signer.key().clone(), None).unwrap();
    let (started, mut starts) = tokio::sync::mpsc::unbounded_channel();
    let (dropped, mut drops) = tokio::sync::mpsc::unbounded_channel();
    let _registration = transport.on_stream(Arc::new(move |_, stream| {
        let started = started.clone();
        let dropped = dropped.clone();
        Box::pin(async move {
            struct OnDrop(tokio::sync::mpsc::UnboundedSender<()>);
            impl Drop for OnDrop {
                fn drop(&mut self) {
                    let _ = self.0.send(());
                }
            }
            let _guard = OnDrop(dropped);
            let _stream = stream;
            started.send(()).unwrap();
            std::future::pending::<()>().await;
            Ok(())
        })
    }));
    let connection = sender.connect(address, super::HARUSPEX_ALPN).await.unwrap();
    let mut streams = Vec::new();
    for _ in 0..super::MAX_INBOUND_STREAMS {
        let (mut send, recv) = connection.open_bi().await.unwrap();
        send.write_all(b"x").await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), starts.recv())
            .await
            .expect("handler should start")
            .unwrap();
        streams.push((send, recv));
    }
    let (mut send, mut recv) = connection.open_bi().await.unwrap();
    send.write_all(b"x").await.unwrap();
    let mut byte = [0];
    assert!(
        tokio::time::timeout(Duration::from_secs(2), recv.read(&mut byte))
            .await
            .expect("excess stream should be refused")
            .is_err()
    );
    assert!(starts.try_recv().is_err());

    connection.close(0u32.into(), b"done");
    for _ in 0..super::MAX_INBOUND_STREAMS {
        tokio::time::timeout(
            super::STREAM_CLOSE_TIMEOUT + Duration::from_secs(2),
            drops.recv(),
        )
        .await
        .expect("closing the connection should stop handlers")
        .unwrap();
    }
    drop(streams);
    transport.shutdown().await.unwrap();
    sender.close().await;
}

#[tokio::test]
async fn connection_close_allows_in_flight_handler_to_finish() {
    let signer = Ed25519Signer::from_seed(&[36; 32]);
    let sender = endpoint(&[35; 32]).await;
    let receiver = endpoint(&[36; 32]).await;
    let address = direct_addr(&receiver);
    let transport = IrohTransport::new(receiver, signer.key().clone(), None).unwrap();
    let (started, mut starts) = tokio::sync::mpsc::unbounded_channel();
    let (finished, mut finishes) = tokio::sync::mpsc::unbounded_channel();
    let continue_handler = Arc::new(tokio::sync::Notify::new());
    let _registration = transport.on_stream(Arc::new({
        let continue_handler = Arc::clone(&continue_handler);
        move |_, _stream| {
            let started = started.clone();
            let finished = finished.clone();
            let continue_handler = Arc::clone(&continue_handler);
            Box::pin(async move {
                started.send(()).unwrap();
                continue_handler.notified().await;
                finished.send(()).unwrap();
                Ok(())
            })
        }
    }));
    let connection = sender.connect(address, super::HARUSPEX_ALPN).await.unwrap();
    let (mut send, _recv) = connection.open_bi().await.unwrap();
    send.write_all(b"x").await.unwrap();
    tokio::time::timeout(Duration::from_secs(2), starts.recv())
        .await
        .unwrap()
        .unwrap();
    connection.close(0u32.into(), b"done");
    tokio::time::sleep(Duration::from_millis(100)).await;
    continue_handler.notify_one();
    tokio::time::timeout(Duration::from_secs(2), finishes.recv())
        .await
        .expect("an in-flight handler should finish after connection closure")
        .unwrap();
    transport.shutdown().await.unwrap();
    sender.close().await;
}

#[tokio::test]
async fn shutdown_is_idempotent_and_stops_inbound_frames() {
    let signer_a = Ed25519Signer::from_seed(&[21; 32]);
    let signer_b = Ed25519Signer::from_seed(&[22; 32]);
    let endpoint_a = endpoint(&[21; 32]).await;
    let endpoint_b = endpoint(&[22; 32]).await;
    let mut book = TestAddressBook::default();
    book.0
        .insert(signer_b.key().clone(), direct_addr(&endpoint_b));
    let transport_a =
        IrohTransport::new(endpoint_a, signer_a.key().clone(), Some(Arc::new(book))).unwrap();
    let transport_b = IrohTransport::new(endpoint_b, signer_b.key().clone(), None).unwrap();
    let (delivered, mut received) = tokio::sync::mpsc::unbounded_channel();
    let _registration = transport_b.on_stream(Arc::new(move |_, stream| {
        let delivered = delivered.clone();
        Box::pin(async move {
            while stream.next_frame().await?.is_some() {
                let _ = delivered.send(());
            }
            Ok(())
        })
    }));
    let stream = transport_a.dial(signer_b.key()).await.unwrap();
    let frame = serde_json::to_vec(&FriendzMessage::Core(CoreMessage::Hello {
        v: 1,
        node_id: signer_a.key().canonical_text().unwrap(),
        username: None,
        avatar_blob_id: None,
        capabilities: Capabilities::new(BrowseCapability::Knock),
    }))
    .unwrap();
    stream.send(frame.clone()).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), received.recv())
        .await
        .unwrap()
        .unwrap();

    transport_b.shutdown().await.unwrap();
    transport_b.shutdown().await.unwrap();
    let _ = stream.send(frame).await;
    assert!(transport_a.dial(signer_b.key()).await.is_err());
    assert!(received.try_recv().is_err());
    transport_a.shutdown().await.unwrap();
}

#[tokio::test]
async fn closing_a_stream_and_shutting_down_still_delivers_its_frames() {
    let signer_a = Ed25519Signer::from_seed(&[24; 32]);
    let signer_b = Ed25519Signer::from_seed(&[25; 32]);
    let endpoint_a = endpoint(&[24; 32]).await;
    let endpoint_b = endpoint(&[25; 32]).await;
    let mut book = TestAddressBook::default();
    book.0
        .insert(signer_b.key().clone(), direct_addr(&endpoint_b));
    let transport_a =
        IrohTransport::new(endpoint_a, signer_a.key().clone(), Some(Arc::new(book))).unwrap();
    let transport_b = IrohTransport::new(endpoint_b, signer_b.key().clone(), None).unwrap();
    let (delivered, mut received) = tokio::sync::mpsc::unbounded_channel();
    let _registration = transport_b.on_stream(Arc::new(move |_, stream| {
        let delivered = delivered.clone();
        Box::pin(async move {
            while stream.next_frame().await?.is_some() {
                let _ = delivered.send(());
            }
            Ok(())
        })
    }));
    let frame = serde_json::to_vec(&FriendzMessage::Core(CoreMessage::Hello {
        v: 1,
        node_id: signer_a.key().canonical_text().unwrap(),
        username: None,
        avatar_blob_id: None,
        capabilities: Capabilities::new(BrowseCapability::Knock),
    }))
    .unwrap();

    // a one-shot send, as the peer core does it, from a process about to exit.
    let stream = transport_a.dial(signer_b.key()).await.unwrap();
    for _ in 0..64 {
        stream.send(frame.clone()).await.unwrap();
    }
    stream.close();
    drop(stream);
    transport_a.shutdown().await.unwrap();

    for _ in 0..64 {
        tokio::time::timeout(Duration::from_secs(5), received.recv())
            .await
            .expect("every frame should arrive")
            .unwrap();
    }
    transport_b.shutdown().await.unwrap();
}

#[tokio::test]
async fn bridge_shutdown_closes_the_peer_endpoint() {
    let signer = Arc::new(Ed25519Signer::from_seed(&[23; 32]));
    let endpoint = endpoint(&[23; 32]).await;
    let transport =
        Arc::new(IrohTransport::new(endpoint.clone(), signer.key().clone(), None).unwrap());
    let store = social_store(signer.key()).await;
    let core = peer(signer.key(), "shutdown", store, transport, signer.clone());
    let bridge = PeerBridge::new(core);

    bridge.shutdown().await.unwrap();
    assert!(endpoint.is_closed());
    bridge.shutdown().await.unwrap();
}

async fn wait_for_incoming_request(core: &PeerCore, from: &PeerKey) -> String {
    tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            let snapshot = core.snapshot().await.unwrap();
            if let Some(request) = snapshot
                .social
                .pending_requests
                .iter()
                .find(|request| &request.body.from.key == from)
            {
                return request.envelope.id.clone();
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("friend request should arrive")
}

async fn wait_for_friend(core: &PeerCore, peer: &PeerKey) {
    tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            let snapshot = core.snapshot().await.unwrap();
            if snapshot.social.edges.iter().any(|edge| {
                edge.peer_key.as_ref() == Some(peer)
                    && matches!(edge.status, FriendStatus::Accepted | FriendStatus::Allowed)
            }) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("friend request should complete");
}

#[tokio::test]
async fn signed_unknown_device_redeems_over_local_iroh() {
    use crate::{
        acl::{sqlite::SqliteResourceHost, Resource, ResourceHost, ResourcePolicy, Role},
        devices::{create_genesis, MemoryDeviceOpStore},
        invite::{sqlite::SqliteInviteStore, InviteCode, InviteCodeType, InviteStore},
        peer::{InviteInput, InviteResult, PeerDeviceOptions},
    };

    let nancy = Arc::new(Ed25519Signer::from_seed(&[45; 32]));
    let guest = Arc::new(Ed25519Signer::from_seed(&[46; 32]));
    let authority = nancy.key().clone();
    let requester = guest.key().clone();
    let host_endpoint = endpoint(&[45; 32]).await;
    let mut book = TestAddressBook::default();
    book.0
        .insert(authority.clone(), direct_addr(&host_endpoint));
    let pool = crate::sqlite::test_pool().await;
    let host_store = Arc::new(SqliteResourceHost::new(pool.clone()));
    let app = Resource::app("wall");
    host_store
        .set_policy(&app, &ResourcePolicy::default())
        .await
        .unwrap();
    let code = "local_iroh_invite".to_owned();
    SqliteInviteStore::new(pool)
        .create_invite(InviteCode {
            id: uuid::Uuid::new_v4(),
            code: code.clone(),
            code_type: InviteCodeType::AppMembership,
            grants_role: Role::Member,
            link_for_user_id: None,
            link_expires_at: None,
            created_at: 0,
            used_at: None,
            used_by: None,
            is_active: true,
            max_uses: 1,
            use_count: 0,
            resource: Some(app.clone()),
            recipient: None,
        })
        .await
        .unwrap();

    let open = |signer: Arc<Ed25519Signer>, transport, name: &'static str| async move {
        let key = signer.key().clone();
        let devices = PeerDeviceOptions::new(key.clone(), Arc::new(MemoryDeviceOpStore::default()));
        devices
            .ops
            .put(&key, &[create_genesis(&signer).unwrap()])
            .await
            .unwrap();
        let mut options = PeerOptions::new(
            SenderProfile {
                name: name.into(),
                bio: None,
                avatar: None,
                accent: None,
            },
            Arc::new(MemorySocialStore::new(key).unwrap()),
            Arc::new(transport),
            signer,
            Arc::new(crate::peer::SystemClock::new()),
            Arc::new(SeqIds::new(name)),
        );
        options.devices = Some(devices);
        options
    };
    let mut host = open(
        nancy,
        IrohTransport::new(host_endpoint, authority.clone(), None).unwrap(),
        "nancy",
    )
    .await;
    host.resource_host = Some(host_store.clone());
    let host = PeerCore::open(host).unwrap();
    let client = PeerCore::open(
        open(
            guest,
            IrohTransport::new(
                endpoint(&[46; 32]).await,
                requester.clone(),
                Some(Arc::new(book)),
            )
            .unwrap(),
            "guest",
        )
        .await,
    )
    .unwrap();
    assert_eq!(
        client
            .invites()
            .redeem(InviteInput::new(authority.clone(), app.id.clone(), code))
            .await
            .unwrap(),
        InviteResult::Joined { role: Role::Member },
    );
    assert_eq!(
        host_store.live_role(&app, &requester, 1).await.unwrap(),
        Some(Role::Member)
    );
    let joined = client.joined_apps().await.unwrap();
    assert_eq!(joined.len(), 1);
    assert_eq!(
        (&joined[0].authority, &joined[0].app),
        (&authority, &app.id)
    );
    client.shutdown().await.unwrap();
    host.shutdown().await.unwrap();
}

#[tokio::test]
async fn local_endpoints_exchange_hello_and_complete_a_friend_request() {
    let signer_a = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let signer_b = Arc::new(Ed25519Signer::from_seed(&[2; 32]));
    let endpoint_a = endpoint(&[1; 32]).await;
    let endpoint_b = endpoint(&[2; 32]).await;
    let key_a = signer_a.key().clone();
    let key_b = signer_b.key().clone();

    let mut book_a = TestAddressBook::default();
    book_a.0.insert(key_b.clone(), direct_addr(&endpoint_b));
    let mut book_b = TestAddressBook::default();
    book_b.0.insert(key_a.clone(), direct_addr(&endpoint_a));
    let book_a: Arc<dyn IrohAddressBook> = Arc::new(book_a);
    let book_b: Arc<dyn IrohAddressBook> = Arc::new(book_b);
    let transport_a =
        Arc::new(IrohTransport::new(endpoint_a, key_a.clone(), Some(book_a)).unwrap());
    let transport_b =
        Arc::new(IrohTransport::new(endpoint_b, key_b.clone(), Some(book_b)).unwrap());
    let core_a = peer(
        &key_a,
        "a",
        social_store(&key_a).await,
        Arc::clone(&transport_a),
        Arc::clone(&signer_a),
    );
    let core_b = peer(
        &key_b,
        "b",
        social_store(&key_b).await,
        Arc::clone(&transport_b),
        Arc::clone(&signer_b),
    );

    send_hello(&transport_a, &key_a, &key_b).await;
    send_hello(&transport_b, &key_b, &key_a).await;

    core_a
        .add_friend(key_b.clone(), Some("hello over iroh".to_owned()))
        .await
        .unwrap();
    let request_id = wait_for_incoming_request(&core_b, &key_a).await;
    core_b
        .accept_request(&key_a, &RequestId::new(&request_id).unwrap())
        .await
        .unwrap();
    wait_for_friend(&core_a, &key_b).await;
    wait_for_friend(&core_b, &key_a).await;

    let unknown = PeerKey {
        scheme: KeyScheme::Unknown {
            id: "future-key".to_owned(),
            version: 1,
            wire_name: "future-key-v1".to_owned(),
        },
        public_key: vec![3; 32],
    };
    let error = match transport_a.dial(&unknown).await {
        Ok(_) => panic!("unknown key scheme must not be dialed"),
        Err(error) => error,
    };
    assert_eq!(error.kind, DialErrorKind::Refused);

    drop(core_a);
    drop(core_b);
}
