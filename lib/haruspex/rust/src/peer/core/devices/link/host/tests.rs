use crate::{
    devices::{
        create_genesis,
        link::{ExistingDevicePhase, LinkMessage},
        DeviceAdmission, DeviceOp, MemoryDeviceOpStore,
    },
    identity::Ed25519Signer,
    peer::Stream,
    social::MemorySocialStore,
    testing::peer::{cast_key, CastName, LoopbackNetwork, ManualClock, SeqIds},
};
use serde_json::Value;
use std::{future::Future, time::Duration};

use super::*;

struct World {
    host: LinkHost,
    existing: PeerCore,
    network: LoopbackNetwork,
    clock: Arc<ManualClock>,
    new_clock: Arc<ManualClock>,
    identity: PeerKey,
    new_key: PeerKey,
    old_ops: Arc<MemoryDeviceOpStore>,
    ops: Arc<MemoryDeviceOpStore>,
}

fn profile() -> SenderProfile {
    SenderProfile {
        name: "nancy".into(),
        bio: None,
        avatar: None,
        accent: None,
    }
}

async fn bounded<T>(future: impl Future<Output = T>) -> T {
    tokio::time::timeout(Duration::from_secs(5), future)
        .await
        .expect("link did not make progress")
}

impl World {
    async fn new(import: Option<Arc<dyn LinkBundleImport>>) -> Self {
        Self::with_preflight_gate(import, None).await
    }

    async fn with_preflight_gate(
        import: Option<Arc<dyn LinkBundleImport>>,
        preflight: Option<Arc<Gate>>,
    ) -> Self {
        let network = LoopbackNetwork::default();
        let clock = Arc::new(ManualClock::default());
        let new_clock = Arc::new(ManualClock::default());
        let old = Arc::new(Ed25519Signer::from_seed(&[21; 32]));
        let new = Arc::new(Ed25519Signer::from_seed(&[22; 32]));
        let identity = old.key().clone();
        let new_key = new.key().clone();
        let old_ops = Arc::new(MemoryDeviceOpStore::default());
        old_ops
            .add(
                &identity,
                &[create_genesis(&old).unwrap()],
                &DeviceLimits::default(),
            )
            .await
            .unwrap();
        let mut options = PeerOptions::new(
            profile(),
            Arc::new(MemorySocialStore::new(identity.clone()).unwrap()),
            Arc::new(network.transport_for(identity.clone())),
            old,
            clock.clone(),
            Arc::new(SeqIds::new("existing")),
        );
        options.devices = Some(PeerDeviceOptions::new(identity.clone(), old_ops.clone()));
        let existing = PeerCore::open(options).unwrap();
        let ops = Arc::new(MemoryDeviceOpStore::default());
        let host_ops: Arc<dyn DeviceOpStore> = match preflight {
            Some(gate) => Arc::new(PausedPreflight {
                gate,
                ops: ops.clone(),
            }),
            None => ops.clone(),
        };
        let mut options = LinkHostOptions::new(
            Arc::new(network.transport_for(new_key.clone())),
            new,
            new_clock.clone(),
            host_ops,
        );
        options.import_bundle = import;
        options.on_link_request = Some(existing.link_request_hook());
        let host = LinkHost::open(options).unwrap();
        Self {
            host,
            existing,
            network,
            clock,
            new_clock,
            identity,
            new_key,
            old_ops,
            ops,
        }
    }

    async fn compare(&self) -> (NewDeviceLink, crate::peer::PeerDeviceLink) {
        let (offer, new) = self.host.open_offer(LinkOfferOptions::default()).unwrap();
        let old = self.existing.link_new_device(&offer, None).unwrap();
        bounded(async {
            new.subscribe()
                .wait_for(|state| state.phase == NewDevicePhase::ComparingCode)
                .await
                .unwrap();
            old.subscribe()
                .wait_for(|state| state.phase == ExistingDevicePhase::ComparingCode)
                .await
                .unwrap();
        })
        .await;
        assert_eq!(new.words(), super::super::words(&old.state()));
        (new, old)
    }

    async fn hello(&self, from: &PeerKey, claim: &PeerKey) -> Box<dyn Stream> {
        let stream = self
            .network
            .transport_for(from.clone())
            .dial(&self.new_key)
            .await
            .unwrap();
        wire::hello(stream.as_ref(), claim, false).await.unwrap();
        stream
    }

    async fn probe_from(&self, from: &PeerKey) -> Option<Vec<u8>> {
        let stream = self.hello(from, from).await;
        let frame = bounded(stream.next_frame()).await.unwrap();
        stream.close();
        frame
    }

    async fn probe(&self) -> Option<Vec<u8>> {
        self.probe_from(&self.identity).await
    }
}

async fn existing_result(
    link: &crate::peer::PeerDeviceLink,
) -> (ExistingDevicePhase, Option<LinkFailure>) {
    let mut updates = link.subscribe();
    let state = bounded(updates.wait_for(|state| {
        matches!(
            state.phase,
            ExistingDevicePhase::Done | ExistingDevicePhase::Failed
        )
    }))
    .await
    .unwrap();
    (state.phase, state.reason)
}

#[tokio::test]
async fn active_cancel_delivers_refused_and_leaves_no_ops() {
    let world = World::new(None).await;
    let (_, new) = world.host.open_offer(LinkOfferOptions::default()).unwrap();
    let stream = world
        .network
        .transport_for(world.identity.clone())
        .dial(&world.new_key)
        .await
        .unwrap();
    wire::hello(stream.as_ref(), &world.identity, false)
        .await
        .unwrap();
    assert!(matches!(
        wire::decode(&bounded(stream.next_frame()).await.unwrap().unwrap()).unwrap(),
        RegisteredMessage::Core(CoreMessage::HelloOk { .. })
    ));
    let page = world
        .existing
        .inbox()
        .list(Default::default())
        .await
        .unwrap();
    let row = page
        .items
        .iter()
        .find(|row| row.kind == "device-link")
        .unwrap();
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../../fixtures/peer/notifications.json"
    ))
    .unwrap();
    assert_eq!(
        serde_json::json!({"kind": row.kind, "state": row.state, "actions": row.actions}),
        fixture["sources"]["deviceLink"]
    );
    let nonce = new.state().offer.nonce;
    wire::send(
        stream.as_ref(),
        crate::devices::link::LinkMessage::Request {
            v: 1,
            nonce: nonce.clone(),
            identity: world.identity.clone(),
            existing_key: world.identity.clone(),
        },
    )
    .await
    .unwrap();
    bounded(async {
        new.subscribe()
            .wait_for(|state| state.phase == NewDevicePhase::ComparingCode)
            .await
            .unwrap();
    })
    .await;
    assert!(new.cancel());
    assert!(matches!(
        bounded(new.wait_for_result()).await,
        Err(LinkHostError::Failed(LinkFailure::Refused))
    ));
    let frame = bounded(stream.next_frame())
        .await
        .unwrap()
        .expect("cancel closed without a result");
    assert!(matches!(
        wire::decode(&frame).unwrap(),
        RegisteredMessage::Registered(crate::devices::link::LinkMessage::Result {
            nonce: sent, ok: false, reason: Some(LinkFailure::Refused), ..
        }) if sent == nonce
    ));
    assert!(bounded(stream.next_frame()).await.unwrap().is_none());
    assert!(world.ops.identities().await.unwrap().is_empty());
    assert_eq!(world.old_ops.list(&world.identity).await.unwrap().len(), 1);
}

#[derive(Default)]
struct Gate {
    started: tokio::sync::Notify,
    release: tokio::sync::Notify,
}

impl Gate {
    async fn pause(&self) {
        self.started.notify_one();
        self.release.notified().await;
    }
}

#[async_trait]
impl LinkBundleImport for Gate {
    async fn import(&self, _: &LinkHostResult) -> Result<(), StoreError> {
        self.pause().await;
        Ok(())
    }
}

struct PausedPreflight {
    gate: Arc<Gate>,
    ops: Arc<MemoryDeviceOpStore>,
}

#[async_trait]
impl DeviceOpStore for PausedPreflight {
    async fn add(
        &self,
        identity: &PeerKey,
        ops: &[DeviceOp],
        limits: &DeviceLimits,
    ) -> Result<DeviceAdmission, StoreError> {
        self.ops.add(identity, ops, limits).await
    }

    async fn list(&self, identity: &PeerKey) -> Result<Vec<DeviceOp>, StoreError> {
        self.gate.pause().await;
        self.ops.list(identity).await
    }

    async fn identities(&self) -> Result<Vec<PeerKey>, StoreError> {
        self.ops.identities().await
    }
}

#[tokio::test]
async fn cancel_during_preflight_leaves_no_stored_ops() {
    let gate = Arc::new(Gate::default());
    let world = World::with_preflight_gate(None, Some(gate.clone())).await;
    let (new, old) = world.compare().await;
    assert!(new.confirm(true));
    assert!(old.confirm(true));
    bounded(gate.started.notified()).await;
    assert!(new.cancel());
    gate.release.notify_one();
    let result = bounded(new.wait_for_result()).await;
    assert!(
        world.ops.identities().await.unwrap().is_empty(),
        "a canceled link stored operations"
    );
    assert!(matches!(
        result,
        Err(LinkHostError::Failed(LinkFailure::Refused))
    ));
    assert_eq!(world.old_ops.list(&world.identity).await.unwrap().len(), 1);
}

#[tokio::test]
async fn install_finishing_after_local_deadline_still_flushes_success() {
    let import = Arc::new(Gate::default());
    let world = World::new(Some(import.clone())).await;
    let (new, old) = world.compare().await;
    assert!(new.confirm(true));
    assert!(old.confirm(true));
    bounded(import.started.notified()).await;
    assert_eq!(world.old_ops.list(&world.identity).await.unwrap().len(), 1);
    world.new_clock.advance(30_001).unwrap();
    import.release.notify_one();
    assert!(bounded(new.wait_for_result()).await.is_ok());
    assert_eq!(
        existing_result(&old).await,
        (ExistingDevicePhase::Done, None)
    );
    assert_eq!(world.old_ops.list(&world.identity).await.unwrap().len(), 2);
}

#[tokio::test]
async fn a_closed_stream_during_install_is_not_a_completed_link() {
    let import = Arc::new(Gate::default());
    let world = World::new(Some(import.clone())).await;
    let (new, old) = world.compare().await;
    assert!(new.confirm(true));
    assert!(old.confirm(true));
    bounded(import.started.notified()).await;
    world.clock.advance(30_001).unwrap();
    world.new_clock.advance(30_001).unwrap();
    assert_eq!(
        existing_result(&old).await,
        (ExistingDevicePhase::Failed, Some(LinkFailure::Timeout))
    );
    import.release.notify_one();
    assert!(matches!(
        bounded(new.wait_for_result()).await,
        Err(LinkHostError::Failed(LinkFailure::Unreachable))
    ));
    assert!(world.host.result().is_none());
    assert_eq!(world.old_ops.list(&world.identity).await.unwrap().len(), 1);
}

#[tokio::test]
async fn links_over_loopback_and_hands_over_to_peer_core() {
    let mut world = World::new(None).await;
    let (new, old) = world.compare().await;
    assert!(new.confirm(true));
    assert!(old.confirm(true));
    let core = bounded(PeerCore::open_from_link(
        &mut world.host,
        profile(),
        Arc::new(MemorySocialStore::new(world.identity.clone()).unwrap()),
        Arc::new(SeqIds::new("joined")),
        |_| {},
    ))
    .await
    .unwrap();
    assert_eq!(
        existing_result(&old).await,
        (ExistingDevicePhase::Done, None)
    );
    let snapshot = core.snapshot().await.unwrap();
    assert_eq!(snapshot.social.local_peer, world.identity);
    assert_eq!(snapshot.device_key, world.new_key);
    assert_eq!(
        world.ops.list(&world.identity).await.unwrap(),
        world.old_ops.list(&world.identity).await.unwrap()
    );
    assert!(matches!(
        world.host.open_offer(LinkOfferOptions::default()),
        Err(LinkHostError::Stopped)
    ));
}

#[tokio::test]
async fn refuses_a_link_without_an_open_offer() {
    let world = World::new(None).await;
    assert!(world.probe().await.is_none());
    assert!(world.ops.identities().await.unwrap().is_empty());
}

#[tokio::test]
async fn refuses_an_expired_offer() {
    let world = World::new(None).await;
    let options = LinkOfferOptions {
        ttl_ms: 1_000,
        ..LinkOfferOptions::default()
    };
    let (_, link) = world.host.open_offer(options).unwrap();
    world.new_clock.advance(1_000).unwrap();
    assert!(world.probe().await.is_none());
    assert!(matches!(
        bounded(link.wait_for_result()).await,
        Err(LinkHostError::Failed(LinkFailure::Expired))
    ));
}

#[tokio::test]
async fn accepts_only_one_link_at_a_time() {
    let world = World::new(None).await;
    let (new, _) = world.compare().await;
    assert!(matches!(
        world.host.open_offer(LinkOfferOptions::default()),
        Err(LinkHostError::Busy)
    ));
    assert!(world.probe().await.is_none());
    assert_eq!(new.state().phase, NewDevicePhase::ComparingCode);
    assert!(new.cancel());
}

#[tokio::test]
async fn binds_the_hello_and_keeps_the_nonce_private_until_proof() {
    let world = World::new(None).await;
    let (_, link) = world
        .host
        .open_with_nonce(LinkOfferOptions::default(), [1; 16])
        .unwrap();
    let stranger = cast_key(CastName::Fritzi);
    let wrong_key = world.hello(stranger, &world.identity).await;
    assert!(bounded(wrong_key.next_frame()).await.unwrap().is_none());
    assert_eq!(link.state().phase, NewDevicePhase::ShowingOffer);

    let stream = world.hello(stranger, stranger).await;
    let reply = bounded(stream.next_frame()).await.unwrap().unwrap();
    let reply: Value = serde_json::from_slice(&reply).unwrap();
    assert_eq!(reply["type"], "hello-ok");
    assert!(reply.get("nonce").is_none());
    assert_eq!(link.state().phase, NewDevicePhase::AwaitingRequest);
    assert_eq!(link.state().peer.as_ref(), Some(stranger));
    assert!(world.probe().await.is_none());
    wire::send(
        stream.as_ref(),
        LinkMessage::Request {
            v: 1,
            nonce: base64url_encode(&[2; 16]),
            identity: stranger.clone(),
            existing_key: stranger.clone(),
        },
    )
    .await
    .unwrap();
    assert!(bounded(stream.next_frame()).await.unwrap().is_none());
    assert!(matches!(
        bounded(link.wait_for_result()).await,
        Err(LinkHostError::Failed(LinkFailure::BadOffer))
    ));
    assert!(world.probe().await.is_none());
}

#[tokio::test]
async fn budgets_link_hellos_by_transport_key_and_resets_after_a_minute() {
    let world = World::new(None).await;
    for _ in 0..3 {
        assert!(world.probe().await.is_none());
    }
    let (_, link) = world.host.open_offer(Default::default()).unwrap();
    assert!(world.probe().await.is_none());
    assert_eq!(link.state().phase, NewDevicePhase::ShowingOffer);
    world.new_clock.advance(60_000).unwrap();
    assert!(world.probe().await.is_some());
}

#[tokio::test]
async fn caps_link_hellos_across_transport_keys() {
    let world = World::new(None).await;
    for seed in 30..60 {
        let signer = Ed25519Signer::from_seed(&[seed; 32]);
        assert!(world.probe_from(signer.key()).await.is_none());
    }
    let (_, link) = world.host.open_offer(Default::default()).unwrap();
    assert!(world.probe().await.is_none());
    assert_eq!(link.state().phase, NewDevicePhase::ShowingOffer);
}

#[tokio::test]
async fn joins_from_the_typescript_transcript() {
    #[derive(serde::Deserialize)]
    struct Transcript {
        now: UnixMillis,
        offer: LinkOffer,
        existing_frames: [Value; 5],
        new_frames: [Value; 4],
    }

    let transcript: Transcript = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/fixtures/devices/link/transcript.json"
    )))
    .unwrap();
    let network = LoopbackNetwork::default();
    let mut seed = [0; 32];
    hex::decode_to_slice(
        "9036a6eccaf65d41e8e243e2fd8d0c4be6b9762ae1e04aea4613b20fcc73b017",
        &mut seed,
    )
    .unwrap();
    let signer = Arc::new(Ed25519Signer::from_seed(&seed));
    let existing = cast_key(CastName::Nancy);
    let ops = Arc::new(MemoryDeviceOpStore::default());
    let host = LinkHost::open(LinkHostOptions::new(
        Arc::new(network.transport_for(signer.key().clone())),
        signer.clone(),
        Arc::new(ManualClock::new(transcript.now)),
        ops.clone(),
    ))
    .unwrap();
    let (text, link) = host
        .open_with_nonce(LinkOfferOptions::default(), [9; 16])
        .unwrap();
    assert_eq!(text, encode_offer(&transcript.offer).unwrap());
    let stream = network
        .transport_for(existing.clone())
        .dial(signer.key())
        .await
        .unwrap();

    let [hello, request, confirm, add, done] = transcript.existing_frames;
    let [hello_ok, confirmed, accepted, result] = transcript.new_frames;
    for (send, expected_reply) in [
        (hello, Some(hello_ok)),
        (request, None),
        (confirm, Some(confirmed)),
        (add, Some(accepted)),
        (done.clone(), Some(result)),
    ] {
        let is_confirm = send["type"] == "haruspex:link-confirm";
        stream
            .send(serde_json::to_vec(&send).unwrap())
            .await
            .unwrap();
        if is_confirm {
            bounded(async {
                link.subscribe()
                    .wait_for(|state| state.phase == NewDevicePhase::ComparingCode)
                    .await
                    .unwrap();
            })
            .await;
            assert!(link.confirm(true));
        }
        if let Some(expected) = expected_reply {
            let frame = bounded(stream.next_frame()).await.unwrap().unwrap();
            assert_eq!(serde_json::from_slice::<Value>(&frame).unwrap(), expected);
        }
    }
    let linked = bounded(link.wait_for_result()).await.unwrap();
    assert_eq!(&linked.devices.identity, existing);
    assert_eq!(
        linked.bundle,
        serde_json::from_value(done["bundle"].clone()).unwrap()
    );
    let mut expected_ops: Vec<crate::devices::DeviceOp> =
        serde_json::from_value(done["ops"].clone()).unwrap();
    expected_ops.sort_by(|left, right| left.id.cmp(&right.id));
    assert_eq!(ops.list(existing).await.unwrap(), expected_ops);
    assert!(bounded(stream.next_frame()).await.unwrap().is_none());
}
