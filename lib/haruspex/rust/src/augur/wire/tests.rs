use super::*;
use iroh::SecretKey;
use std::time::Duration;

fn peer() -> EndpointInfo {
    EndpointInfo::from_parts(
        SecretKey::generate().public(),
        EndpointData::from_iter([TransportAddr::Ip("127.0.0.1:1234".parse().unwrap())]),
    )
}

async fn next(stream: &mut BoxStream<DiscoveredPeer>) -> DiscoveredPeer {
    tokio::time::timeout(Duration::from_secs(1), stream.next())
        .await
        .unwrap()
        .unwrap()
}

async fn assert_pending(stream: &mut BoxStream<DiscoveredPeer>) {
    assert!(
        tokio::time::timeout(Duration::from_millis(10), stream.next())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn registers_before_synchronous_start_callbacks() {
    let registry = DiscoveryRegistry::new();
    let info = peer();
    let mut stream = registry.subscribe(|| registry.found(info.clone()), || {});
    assert!(
        matches!(next(&mut stream).await, DiscoveredPeer::Found { endpoint_id, .. }
        if endpoint_id == info.endpoint_id)
    );
}

#[tokio::test]
async fn late_subscribers_replay_snapshot_then_receive_changes_and_losses() {
    let registry = DiscoveryRegistry::new();
    let _first = registry.subscribe(|| {}, || {});
    let mut info = peer();
    registry.found(info.clone());
    let mut second = registry.subscribe(|| panic!("browser already running"), || {});
    assert!(
        matches!(next(&mut second).await, DiscoveredPeer::Found { endpoint_info, .. }
        if endpoint_info == info)
    );
    info.data = EndpointData::from_iter([TransportAddr::Ip("127.0.0.1:5678".parse().unwrap())]);
    registry.found(info.clone());
    assert!(
        matches!(next(&mut second).await, DiscoveredPeer::Found { endpoint_info, .. }
        if endpoint_info == info)
    );
    registry.lost(info.endpoint_id);
    assert!(
        matches!(next(&mut second).await, DiscoveredPeer::Lost { endpoint_id }
        if endpoint_id == info.endpoint_id)
    );
    let mut third = registry.subscribe(|| panic!("browser already running"), || {});
    assert_pending(&mut third).await;
}

#[tokio::test]
async fn duplicate_announcements_do_not_repeat_found_events() {
    let registry = DiscoveryRegistry::new();
    let mut stream = registry.subscribe(|| {}, || {});
    let info = peer();
    registry.found(info.clone());
    next(&mut stream).await;
    registry.found(info);
    assert_pending(&mut stream).await;
}

#[tokio::test]
async fn slow_subscribers_resync_after_more_than_twenty_events() {
    let registry = DiscoveryRegistry::new();
    let mut stream = registry.subscribe(|| {}, || {});
    let original = peer();
    registry.found(original.clone());
    next(&mut stream).await;
    let peers: Vec<_> = (0..100).map(|_| peer()).collect();
    for info in &peers {
        registry.found(info.clone());
    }
    registry.lost(original.endpoint_id);
    let mut found = BTreeMap::new();
    let mut lost = Vec::new();
    for _ in 0..101 {
        match next(&mut stream).await {
            DiscoveredPeer::Found {
                endpoint_id,
                endpoint_info,
            } => {
                found.insert(endpoint_id, endpoint_info);
            }
            DiscoveredPeer::Lost { endpoint_id } => lost.push(endpoint_id),
        }
    }
    assert_eq!(found.len(), 100);
    assert_eq!(lost, vec![original.endpoint_id]);
    let mut reopened = registry.subscribe(|| panic!("browser already running"), || {});
    for _ in 0..100 {
        assert!(
            matches!(next(&mut reopened).await, DiscoveredPeer::Found { endpoint_id, .. }
            if found.contains_key(&endpoint_id))
        );
    }
    let final_peer = peer();
    registry.found(final_peer.clone());
    assert_eq!(
        next(&mut stream).await.endpoint_id(),
        final_peer.endpoint_id
    );
    assert_eq!(
        next(&mut reopened).await.endpoint_id(),
        final_peer.endpoint_id
    );
}

#[tokio::test]
async fn cached_peer_is_immediately_available_to_a_new_resolver() {
    let registry = DiscoveryRegistry::new();
    let _browser = registry.subscribe(|| {}, || {});
    let info = peer();
    registry.found(info.clone());
    let mut resolver = registry.resolve(
        info.endpoint_id,
        "test",
        || panic!("browser already running"),
        || {},
    );
    let item = tokio::time::timeout(Duration::from_secs(1), resolver.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(item.endpoint_info(), &info);
}

#[tokio::test]
async fn a_resolver_keeps_discovery_alive_while_the_modal_is_closed() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let registry = DiscoveryRegistry::new();
    let browser = registry.subscribe(|| {}, || panic!("resolver still active"));
    let info = peer();
    registry.found(info.clone());
    let stops = Arc::new(AtomicUsize::new(0));
    let stopped = stops.clone();
    let resolver = registry.resolve(
        info.endpoint_id,
        "test",
        || panic!("browser already running"),
        move || {
            stopped.fetch_add(1, Ordering::SeqCst);
        },
    );
    drop(browser);
    let mut reopened = registry.subscribe(|| panic!("resolver still active"), || {});
    assert_eq!(next(&mut reopened).await.endpoint_id(), info.endpoint_id);
    drop(reopened);
    assert_eq!(stops.load(Ordering::SeqCst), 0);
    drop(resolver);
    assert_eq!(stops.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn last_drop_clears_snapshot_and_reopening_starts_fresh() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let registry = DiscoveryRegistry::new();
    let stops = Arc::new(AtomicUsize::new(0));
    let stopped = stops.clone();
    let first = registry.subscribe(
        || {},
        move || {
            stopped.fetch_add(1, Ordering::SeqCst);
        },
    );
    let second = registry.subscribe(|| panic!("browser already running"), || {});
    registry.found(peer());
    drop(second);
    assert_eq!(stops.load(Ordering::SeqCst), 0);
    drop(first);
    assert_eq!(stops.load(Ordering::SeqCst), 1);
    registry.found(peer());
    let mut reopened = registry.subscribe(|| {}, || {});
    assert_pending(&mut reopened).await;
    let info = peer();
    registry.found(info.clone());
    assert_eq!(next(&mut reopened).await.endpoint_id(), info.endpoint_id);
}

#[test]
fn a_new_start_cannot_overtake_the_last_consumers_stop() {
    use std::sync::mpsc;
    let registry = DiscoveryRegistry::new();
    let (stopping, wait_stopping) = mpsc::channel();
    let (release, wait_release) = mpsc::channel();
    let stream = registry.subscribe(
        || {},
        move || {
            stopping.send(()).unwrap();
            wait_release.recv_timeout(Duration::from_secs(5)).unwrap();
        },
    );
    std::thread::scope(|scope| {
        scope.spawn(move || drop(stream));
        wait_stopping.recv_timeout(Duration::from_secs(1)).unwrap();
        let (started, wait_started) = mpsc::channel();
        let registry = registry.clone();
        scope.spawn(move || {
            let _stream = registry.subscribe(
                || {
                    started.send(()).unwrap();
                },
                || {},
            );
        });
        assert!(wait_started
            .recv_timeout(Duration::from_millis(20))
            .is_err());
        release.send(()).unwrap();
        wait_started.recv_timeout(Duration::from_secs(1)).unwrap();
    });
}

#[test]
fn instance_name_round_trips() {
    let id = SecretKey::generate().public();
    let encoded = encode_instance_name(id);
    // matches the exact shape `iroh-mdns-address-lookup` itself
    // documents (52 lowercase base32 chars for a 32-byte key).
    assert_eq!(encoded.len(), 52);
    assert!(encoded
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()));
    assert_eq!(decode_instance_name(&encoded), Some(id));
}

#[test]
fn decode_rejects_garbage() {
    assert_eq!(decode_instance_name("not-a-real-instance-name"), None);
}
