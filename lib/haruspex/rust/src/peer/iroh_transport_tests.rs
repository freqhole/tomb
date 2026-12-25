use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::Arc,
    time::Duration,
};

use iroh::endpoint::presets;
use iroh::{Endpoint, EndpointAddr, RelayMode, SecretKey};

use crate::{
    friend::FriendStatus,
    identity::{foundation::KeyScheme, Ed25519Signer, PeerKey},
    peer::{
        load_or_create_key, DialErrorKind, IrohAddressBook, IrohTransport, PeerBridge, PeerCore,
        PeerOptions, Transport, PEER_CORE_APP,
    },
    protocol::{BrowseCapability, Capabilities, CoreMessage, FriendzMessage},
    record::{Envelope, Enveloped},
    social::{
        AppGrantBody, DeltaOperation, MemorySocialStore, Reachability, RequestId, Scope,
        ScopedVerb, SenderProfile, SocialDelta, SocialPolicy, SocialRecord, SocialStore, Verb,
    },
    testing::peer::{ManualClock, SeqIds},
};

#[derive(Default)]
struct TestAddressBook(HashMap<PeerKey, EndpointAddr>);

impl IrohAddressBook for TestAddressBook {
    fn resolve(&self, peer: &PeerKey) -> Option<EndpointAddr> {
        self.0.get(peer).cloned()
    }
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

fn direct_addr(endpoint: &Endpoint) -> EndpointAddr {
    let port = endpoint.addr().ip_addrs().next().unwrap().port();
    EndpointAddr::new(endpoint.id())
        .with_ip_addr(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port))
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
