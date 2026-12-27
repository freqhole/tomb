use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    io,
    path::PathBuf,
    sync::atomic::{AtomicBool, Ordering},
};

use ::iroh::{
    address_lookup::{PkarrPublisher, PkarrResolver},
    endpoint::{presets, Builder as EndpointBuilder},
    Endpoint, RelayMode, RelayUrl, SecretKey,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::{
    devices::{DeviceLimits, DeviceOpStore, MemoryDeviceOpStore},
    identity::PeerKey,
    inbox::{InboxAction, InboxItemDelivery, InboxSummary, OpenLink, SocialInboxStore},
    peer::core::groups::{
        seed_groups, SeedGroupMembership, SeedGroupMembershipStatus, SeedGroupRecord,
    },
    peer::core::shares::receive_local,
    peer::{
        avatar::{AvatarStore, MemoryAvatarStore},
        iroh_transport::grant_peer_core,
        IdSource, IrohTransport, PeerChatOptions, PeerDeviceOptions, PeerOptions, PeerSyncOptions,
        RandomIds, ReachableHandler, StatusHandler, Stream, StreamHandler, SystemClock, Transport,
        TransportStatus,
    },
    protocol::GroupCard,
    record::RecordLimits,
    social::{
        calculate_friend_request_deadline, decision_ids_for, ContactProfile, DecisionIds,
        DeltaOperation, Effect, EffectExecutor, EffectReceipt, EffectReport, EffectStatus,
        FriendOutcome, FriendRequestOutcomeEvent, IncomingFriendRequest, Introduction,
        MemorySocialStore, OpaqueSocialRecord, PresenceAudience, Reachability, RelayDelivery,
        RelayEvent, RelayOriginBinding, RequestId, RequestSource, SenderProfile, SocialLimits,
        SocialRecord, SocialRecordKind, SocialRuntime, SocialScope, SocialServiceImpl, SocialStore,
        UnixMillis,
    },
};

use super::*;

type ConfigurePorts = Box<dyn FnOnce(&mut BootstrapPorts) + Send + Sync>;

#[derive(Clone, Default)]
#[non_exhaustive]
pub struct BootstrapPaths {
    pub social: Option<PathBuf>,
    pub devices: Option<PathBuf>,
    pub avatars: Option<PathBuf>,
    pub seal: Option<PathBuf>,
    pub key: Option<PathBuf>,
}

#[non_exhaustive]
pub struct BootstrapOptions {
    pub data_dir: PathBuf,
    pub paths: BootstrapPaths,
    /// ignores all paths and uses in-memory adapters.
    pub memory: bool,
    /// starts as this cast member with public demo keys; requires memory storage.
    pub seed: Option<String>,
    pub on_change: Option<ChangeHook>,
    pub clock: Option<Arc<dyn Clock>>,
    pub ids: Option<Arc<dyn IdSource>>,
    pub configure: Option<ConfigurePorts>,
    #[cfg(feature = "test-utils")]
    pub(crate) test_transport: Option<Arc<dyn Transport>>,
    /// endpoint networking options: `None` uses the public n0 relays and
    /// pkarr discovery. custom relays replace that relay list; a discovery
    /// callback replaces the n0 pkarr publisher and resolver. public relays
    /// and discovery services can observe connection metadata and published
    /// node addresses, but iroh transport content is end-to-end encrypted.
    pub relays: Option<Vec<RelayUrl>>,
    pub discovery: Option<Arc<dyn Fn(EndpointBuilder) -> EndpointBuilder + Send + Sync>>,
    /// the app's social limits over the defaults, for the opened, linked or seeded peer.
    pub limits: SocialLimits,
    /// sealed chat is enabled by default when the `seal` feature is compiled.
    pub chat: bool,
    /// the host's deletion of this device's data for `erase_device`; without one, erase is refused.
    pub wipe: Option<Arc<dyn crate::peer::WipePort>>,
}

impl BootstrapOptions {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            data_dir: data_dir.into(),
            paths: BootstrapPaths::default(),
            memory: false,
            seed: None,
            on_change: None,
            clock: None,
            ids: None,
            configure: None,
            #[cfg(feature = "test-utils")]
            test_transport: None,
            relays: None,
            discovery: None,
            limits: SocialLimits::default(),
            chat: true,
            wipe: None,
        }
    }
}

/// opens a returning identity or reports an empty installation without creating files or starting
/// iroh. a seed starts a named cast member in memory; use `configure` to replace ports otherwise.
pub async fn open_bootstrap(mut options: BootstrapOptions) -> Result<Bootstrap, BootstrapError> {
    let seed = match options.seed.take() {
        Some(name) => {
            if !options.memory {
                return Err(BootstrapError::SeedRequiresMemory);
            }
            if options.configure.is_some() {
                return Err(BootstrapError::SeedPortsOverride);
            }
            Some(CastSeed::load(name)?)
        }
        None => None,
    };
    let store: Arc<dyn BootstrapStore> = if options.memory {
        Arc::new(MemoryBootstrapStore::default())
    } else {
        Arc::new(FileBootstrapStore::new(
            options
                .paths
                .key
                .take()
                .unwrap_or_else(|| options.data_dir.join("iroh-secret-key")),
        ))
    };
    let clock = options
        .clock
        .take()
        .unwrap_or_else(|| Arc::new(SystemClock::new()));
    let on_change = options.on_change.clone();
    let configure = options.configure.take();
    let endpoint_options = IrohEndpointOptions::from(&options);
    let mut ports = BootstrapPorts::new(
        store,
        Arc::new(Runtime {
            options,
            clock: clock.clone(),
            seed: seed.clone(),
        }),
        clock,
    );
    ports.link = Some(Arc::new(IrohLink { endpoint_options }));
    ports.on_change = on_change;
    if let Some(configure) = configure {
        configure(&mut ports);
    }
    let bootstrap = Bootstrap::new(ports);
    if let Some(seed) = seed {
        bootstrap.open().await?;
        let person = &seed.world.people[&seed.name];
        let selected_settings = seed.world.settings[&seed.name];
        let mut profile = CreateIdentityInput::new(person.name.clone());
        profile.bio = Some(person.bio.clone());
        profile.settings = Some(BootstrapSettings {
            reachability: Some(selected_settings.reachability),
            presence_audience: Some(selected_settings.presence_audience),
            requests: None,
        });
        bootstrap.create_identity(profile).await?;
    } else {
        bootstrap.open().await?;
    }
    Ok(bootstrap)
}

struct Runtime {
    options: BootstrapOptions,
    clock: Arc<dyn Clock>,
    seed: Option<CastSeed>,
}

const N0_DEFAULT_RELAY_URLS: &[&str] = &[
    "https://use1-1.relay.n0.iroh.link/",
    "https://usw1-1.relay.n0.iroh.link/",
    "https://euc1-1.relay.n0.iroh.link/",
    "https://aps1-1.relay.n0.iroh.link/",
];

#[derive(Clone, Default)]
struct IrohEndpointOptions {
    relays: Option<Vec<RelayUrl>>,
    discovery: Option<Arc<dyn Fn(EndpointBuilder) -> EndpointBuilder + Send + Sync>>,
}

impl From<&BootstrapOptions> for IrohEndpointOptions {
    fn from(options: &BootstrapOptions) -> Self {
        Self {
            relays: options.relays.clone(),
            discovery: options.discovery.clone(),
        }
    }
}

fn endpoint_builder(options: &IrohEndpointOptions, key: &[u8; 32]) -> EndpointBuilder {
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

struct IrohLink {
    endpoint_options: IrohEndpointOptions,
}

#[async_trait]
impl BootstrapLink for IrohLink {
    async fn prepare(&self, key: &[u8; 32]) -> Result<Arc<dyn Transport>, BootstrapError> {
        let endpoint = endpoint_builder(&self.endpoint_options, key)
            .bind()
            .await
            .map_err(BootstrapError::failed)?;
        let signer = Ed25519Signer::from_seed(key);
        Ok(Arc::new(
            IrohTransport::new(endpoint, signer.key().clone(), None)
                .map_err(BootstrapError::failed)?,
        ))
    }
}

struct DeferredIrohState {
    transport: Option<Arc<dyn Transport>>,
    stream: Option<(Arc<AtomicBool>, StreamHandler)>,
    reachable: Option<(Arc<AtomicBool>, ReachableHandler)>,
    listeners: Vec<StatusHandler>,
    status: TransportStatus,
    stopped: bool,
}

struct DeferredIrohTransport {
    self_key: PeerKey,
    key: [u8; 32],
    endpoint_options: IrohEndpointOptions,
    state: Mutex<DeferredIrohState>,
    started: AtomicBool,
}

impl DeferredIrohTransport {
    fn new(key: [u8; 32], self_key: PeerKey, endpoint_options: IrohEndpointOptions) -> Self {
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
        let transport = self.state.lock().unwrap().transport.clone();
        match transport {
            Some(transport) => transport.dial(to).await,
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

pub(super) struct Stores {
    pub social: Arc<dyn SocialStore>,
    pub devices: Arc<dyn DeviceOpStore>,
    pub avatars: Arc<dyn AvatarStore>,
    #[cfg(feature = "seal")]
    pub seal: Option<Arc<dyn crate::seal::SealStore>>,
}

#[async_trait]
impl BootstrapRuntime for Runtime {
    async fn generate(&self) -> Result<[u8; 32], BootstrapError> {
        Ok(self.seed.as_ref().map_or_else(
            || SecretKey::generate().to_bytes(),
            |seed| cast_secret(&seed.world.people[&seed.name].seed),
        ))
    }

    async fn start(
        &self,
        material: &BootstrapMaterial,
        linked_transport: Option<Arc<dyn Transport>>,
    ) -> Result<PeerCore, BootstrapError> {
        let stores = if self.options.memory {
            Stores {
                social: Arc::new(
                    MemorySocialStore::new(material.identity.clone())
                        .map_err(BootstrapError::failed)?,
                ),
                devices: Arc::new(MemoryDeviceOpStore::default()),
                avatars: Arc::new(MemoryAvatarStore::default()),
                #[cfg(feature = "seal")]
                seal: if self.options.chat {
                    Some(Arc::new(crate::seal::MemorySealStore::default()))
                } else {
                    None
                },
            }
        } else {
            super::sqlite::stores(&self.options, &material.identity).await?
        };
        let admission = stores
            .devices
            .add(&material.identity, &material.ops, &DeviceLimits::default())
            .await
            .map_err(BootstrapError::failed)?;
        if !admission.refused.is_empty() || !admission.invalid.is_empty() {
            return Err(BootstrapError::failed(
                "stored device operations were refused",
            ));
        }
        // every identity's own peer core may write its friends dataset, seeded or not.
        grant_peer_core(stores.social.as_ref())
            .await
            .map_err(BootstrapError::failed)?;
        let (mut identity, settings) = profile(material)?;
        if let BootstrapOrigin::Linked { bundle } = &material.origin {
            if let Some(status) = &bundle.profile_status {
                PeerCore::seed_linked_status(
                    stores.social.as_ref(),
                    &identity,
                    status,
                    self.clock.now(),
                )
                .await
                .map_err(BootstrapError::failed)?;
            }
        }
        if let Some(seed) = &self.seed {
            identity.accent = Some(seed.world.people[&seed.name].accent);
            seed_social(
                seed,
                stores.social.clone(),
                material,
                &identity,
                &self.clock,
            )
            .await?;
        }
        #[cfg(feature = "test-utils")]
        let linked_transport = linked_transport.or_else(|| self.options.test_transport.clone());
        let transport = linked_transport.unwrap_or_else(|| {
            Arc::new(DeferredIrohTransport::new(
                material.key,
                material.identity.clone(),
                IrohEndpointOptions::from(&self.options),
            ))
        });
        let avatar = match &material.origin {
            BootstrapOrigin::Created { .. } => identity.avatar.take().map(|data| {
                let hash = crate::peer::avatar::hash(&data);
                identity.avatar = Some(hash.clone());
                (hash, data)
            }),
            _ => None,
        };
        let mut options = PeerOptions::new(
            identity,
            stores.social,
            transport,
            Arc::new(Ed25519Signer::from_seed(&material.key)),
            self.clock.clone(),
            self.options
                .ids
                .clone()
                .unwrap_or_else(|| Arc::new(RandomIds)),
        );
        let mut devices = PeerDeviceOptions::new(material.identity.clone(), stores.devices);
        devices.sync = Some(PeerSyncOptions::default());
        options.devices = Some(devices);
        options.avatar_store = stores.avatars.clone();
        #[cfg(feature = "seal")]
        if let Some(seal_store) = stores.seal {
            let identity = material
                .identity
                .canonical_text()
                .map_err(BootstrapError::failed)?;
            let me = crate::seal::DeviceSeed {
                seed: material.key,
                identity,
            };
            let rng = crate::seal::SealRng::Seeded(*blake3::hash(&material.key).as_bytes());
            let seal = crate::peer::ManagedSeal::open(
                seal_store,
                me,
                crate::seal::SealOptions::default(),
                rng,
            )
            .await
            .map_err(BootstrapError::failed)?;
            options.chat = Some(PeerChatOptions::new(Arc::new(seal), None));
        }
        options.reachability = settings.reachability.unwrap_or(Reachability::Friends);
        options.initial_audience = settings
            .presence_audience
            .unwrap_or(PresenceAudience::Friends);
        options.on_change = self.options.on_change.clone();
        options.limits = self.options.limits;
        options.wipe = self.options.wipe.clone();
        let peer = PeerCore::open(options).map_err(BootstrapError::failed)?;
        if let Some(status) = self
            .seed
            .as_ref()
            .and_then(|seed| seed.world.people[&seed.name].status.clone())
        {
            let patch = crate::peer::ProfilePatch {
                status: Some(Some(status)),
                ..Default::default()
            };
            if let Err(error) = peer.profile_update(patch).await {
                let _ = peer.shutdown().await;
                return Err(BootstrapError::failed(format!(
                    "could not seed profile: {error}"
                )));
            }
        }
        if let Some((hash, data)) = avatar {
            let card = peer
                .profile_get()
                .await
                .map_err(BootstrapError::failed)?
                .card;
            if card.avatar.as_ref() == Some(&hash)
                && stores
                    .avatars
                    .get(&hash)
                    .await
                    .map_err(BootstrapError::failed)?
                    .is_none()
            {
                stores
                    .avatars
                    .put(&hash, &data)
                    .await
                    .map_err(BootstrapError::failed)?;
            }
        }
        Ok(peer)
    }
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct CastWorld {
    version: u8,
    people: BTreeMap<String, CastPerson>,
    friends: Vec<CastFriend>,
    requests: Vec<CastRequest>,
    ignored: Vec<CastIgnored>,
    groups: Vec<CastGroup>,
    chats: Vec<chat::CastChat>,
    shares: Vec<CastShare>,
    settings: BTreeMap<String, CastSettings>,
    personas: BTreeMap<String, CastPersona>,
    #[serde(default)]
    seeds: BTreeMap<String, CastNamedSeed>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct CastNamedSeed {
    people: BTreeMap<String, CastPerson>,
    personas: BTreeMap<String, CastPersona>,
    #[serde(rename = "friends")]
    _friends: Vec<CastFriend>,
    #[serde(rename = "requests")]
    _requests: Vec<CastRequest>,
    #[serde(rename = "ignored")]
    _ignored: Vec<CastIgnored>,
    #[serde(rename = "groups")]
    _groups: Vec<CastGroup>,
    #[serde(rename = "chats")]
    _chats: Vec<chat::CastChat>,
    #[serde(rename = "shares")]
    _shares: Vec<CastShare>,
    #[serde(rename = "settings")]
    _settings: BTreeMap<String, CastSettings>,
    #[serde(rename = "blocks")]
    _blocks: Vec<CastSeedBlock>,
    #[serde(rename = "offline")]
    _offline: Vec<String>,
    #[serde(rename = "apps")]
    _apps: BTreeMap<String, Vec<String>>,
    #[serde(rename = "statuses")]
    _statuses: BTreeMap<String, CastSeedStatus>,
    #[serde(rename = "now")]
    _now: i64,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct CastSeedBlock {
    #[serde(rename = "owner")]
    _owner: String,
    #[serde(rename = "peer")]
    _peer: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CastSeedStatus {
    #[serde(rename = "text")]
    _text: String,
    #[serde(rename = "emoji", default)]
    _emoji: Option<String>,
    #[serde(rename = "clearAt", default)]
    _clear_at: Option<i64>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct CastPerson {
    name: String,
    bio: String,
    accent: i64,
    seed: String,
    #[serde(default)]
    status: Option<serde_json::Value>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct CastFriend {
    from: String,
    to: String,
    tags: Vec<String>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct CastRequest {
    from: String,
    to: String,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct CastIgnored {
    owner: String,
    requester: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CastGroup {
    name: String,
    description: String,
    accent: i64,
    owner: String,
    members: Vec<String>,
    pending_invitees: Vec<String>,
    created_at: i64,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CastSettings {
    reachability: Reachability,
    presence_audience: PresenceAudience,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CastPersona {
    #[serde(default)]
    pub friend_request: Option<CastPersonaFriendRequest>,
    #[serde(default)]
    pub chat: Option<CastPersonaChat>,
    #[serde(default)]
    pub presence: Option<CastPersonaPresence>,
    #[serde(default)]
    pub app_use: Option<Vec<CastPersonaAppUse>>,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CastPersonaAnswer {
    Accept,
    Decline,
    Never,
    Delayed,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CastPersonaDecision {
    Accept,
    Decline,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CastPersonaFriendRequest {
    pub answer: CastPersonaAnswer,
    #[serde(default)]
    pub decision: Option<CastPersonaDecision>,
    #[serde(default)]
    pub after: Option<String>,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CastPersonaChatBehavior {
    Reply,
    NoReply,
    Emoji,
    Cycle,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CastPersonaCommandScope {
    Anyone,
    Owner,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CastPersonaCommands {
    pub scope: CastPersonaCommandScope,
    pub enabled: Vec<String>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CastPersonaChat {
    pub behavior: CastPersonaChatBehavior,
    #[serde(default)]
    pub replies: Option<Vec<String>>,
    #[serde(default)]
    pub reactions: Option<Vec<String>>,
    #[serde(default)]
    pub commands: Option<CastPersonaCommands>,
    #[serde(default)]
    pub triggers: Option<Vec<CastPersonaTrigger>>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CastPersonaTrigger {
    pub phrase: String,
    #[serde(default)]
    pub reply: Option<String>,
    #[serde(default)]
    pub reaction: Option<String>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CastPersonaPresenceBehavior {
    Flap,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CastPersonaPresence {
    pub behavior: CastPersonaPresenceBehavior,
    pub online_for: String,
    pub offline_for: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CastPersonaAppUse {
    pub app: String,
    pub action: String,
    pub every: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CastCommandVocabulary {
    version: u8,
    commands: BTreeMap<String, CastCommandDefinition>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CastCommandDefinition {
    args: serde_json::Value,
}

#[derive(Clone)]
pub(crate) struct CastSeed {
    name: String,
    world: CastWorld,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CastShare {
    id: String,
    from: String,
    to: String,
    app: String,
    title: String,
    payload_ref: OpenLink,
}

impl CastSeed {
    #[cfg(feature = "test-utils")]
    pub(crate) fn persona(&self) -> CastPersona {
        self.world.personas[&self.name].clone()
    }

    pub(crate) fn load(name: String) -> Result<Self, BootstrapError> {
        let world = parse_cast_world(
            include_str!("../../../fixtures/world/world.json"),
            include_str!("../../../fixtures/world/vocabulary.json"),
        )?;
        let names: Vec<_> = world.people.keys().cloned().collect();
        if !world.people.contains_key(&name) {
            return Err(BootstrapError::UnknownCastName {
                name,
                available: names.join(", "),
            });
        }
        if world.people.len() != world.settings.len()
            || world
                .people
                .keys()
                .any(|person| !world.settings.contains_key(person))
        {
            return Err(BootstrapError::failed(
                "cast settings must match the people",
            ));
        }
        let mut labels = HashSet::new();
        let mut keys = HashSet::new();
        for person in world.people.values() {
            if !labels.insert(person.seed.clone()) {
                return Err(BootstrapError::failed("duplicate cast seed labels"));
            }
            if !keys.insert(
                Ed25519Signer::from_seed(&cast_secret(&person.seed))
                    .key()
                    .clone(),
            ) {
                return Err(BootstrapError::failed("duplicate cast identity keys"));
            }
        }
        let mut pairs = HashSet::new();
        for (from, to) in world
            .friends
            .iter()
            .map(|friend| (&friend.from, &friend.to))
            .chain(
                world
                    .requests
                    .iter()
                    .map(|request| (&request.from, &request.to)),
            )
        {
            if from == to || !world.people.contains_key(from) || !world.people.contains_key(to) {
                return Err(BootstrapError::failed(format!(
                    "invalid cast relationship: {from} to {to}"
                )));
            }
            let pair = if from < to {
                (from.clone(), to.clone())
            } else {
                (to.clone(), from.clone())
            };
            if !pairs.insert(pair) {
                return Err(BootstrapError::failed("duplicate cast relationship"));
            }
        }
        if world
            .friends
            .iter()
            .any(|friend| !crate::social::valid_tag_list(&friend.tags))
        {
            return Err(BootstrapError::failed("invalid cast friend tags"));
        }
        let mut ignored = HashSet::new();
        for row in &world.ignored {
            if row.owner == row.requester
                || !world.people.contains_key(&row.owner)
                || !world.people.contains_key(&row.requester)
                || !ignored.insert((&row.owner, &row.requester))
            {
                return Err(BootstrapError::failed("invalid cast ignored identity"));
            }
        }
        validate_cast_groups(&world)?;
        chat::validate_cast_chats(&world)?;
        let mut share_ids = HashSet::new();
        for share in &world.shares {
            let friends = world.friends.iter().any(|friend| {
                (friend.from == share.from && friend.to == share.to)
                    || (friend.from == share.to && friend.to == share.from)
            });
            if !friends || !share_ids.insert(&share.id) {
                return Err(BootstrapError::failed("invalid cast share"));
            }
        }
        Ok(Self { name, world })
    }
}

fn parse_cast_world(world_json: &str, vocabulary_json: &str) -> Result<CastWorld, BootstrapError> {
    let world: CastWorld = serde_json::from_str(world_json).map_err(BootstrapError::failed)?;
    let vocabulary: CastCommandVocabulary =
        serde_json::from_str(vocabulary_json).map_err(BootstrapError::failed)?;
    if world.version != 7 || vocabulary.version != 1 {
        return Err(BootstrapError::failed(
            "unsupported cast world or vocabulary version",
        ));
    }
    validate_cast_personas(&world, &vocabulary.commands)?;
    for seed in world.seeds.values() {
        if seed.people.len() != seed.personas.len()
            || seed.people.keys().any(|name| {
                world.people.contains_key(name) || !seed.personas.contains_key(name)
            })
        {
            return Err(BootstrapError::failed("seed people and personas must match and be new"));
        }
        let mut combined = world.clone();
        combined.people.extend(seed.people.clone());
        combined.personas.extend(seed.personas.clone());
        validate_cast_personas(&combined, &vocabulary.commands)?;
    }
    Ok(world)
}

fn validate_cast_personas(
    world: &CastWorld,
    commands: &BTreeMap<String, CastCommandDefinition>,
) -> Result<(), BootstrapError> {
    if world.people.len() != world.personas.len()
        || world
            .people
            .keys()
            .any(|person| !world.personas.contains_key(person))
    {
        return Err(BootstrapError::failed(
            "cast personas must match the people",
        ));
    }
    if commands.is_empty() || commands.keys().any(|name| !name.starts_with('/')) {
        return Err(BootstrapError::failed("invalid persona command vocabulary"));
    }
    if commands.values().any(|command| !command.args.is_object()) {
        return Err(BootstrapError::failed("invalid persona command arguments"));
    }

    for (name, persona) in &world.personas {
        if let Some(request) = &persona.friend_request {
            match request.answer {
                CastPersonaAnswer::Delayed => {
                    let Some(decision) = request.decision else {
                        return Err(BootstrapError::failed(format!(
                            "delayed cast request needs a decision: {name}"
                        )));
                    };
                    match decision {
                        CastPersonaDecision::Accept | CastPersonaDecision::Decline => {}
                    }
                    let Some(after) = request.after.as_deref() else {
                        return Err(BootstrapError::failed(format!(
                            "delayed cast request needs a duration: {name}"
                        )));
                    };
                    crate::peer::parse_duration(after).map_err(BootstrapError::failed)?;
                }
                _ if request.decision.is_some() || request.after.is_some() => {
                    return Err(BootstrapError::failed(format!(
                        "non-delayed cast request cannot have a decision or duration: {name}"
                    )));
                }
                _ => {}
            }
        }
        if let Some(chat) = &persona.chat {
            let has_replies = chat.replies.as_ref().is_some_and(|items| !items.is_empty());
            let has_reactions = chat
                .reactions
                .as_ref()
                .is_some_and(|items| !items.is_empty());
            let content_valid = match chat.behavior {
                CastPersonaChatBehavior::Reply => has_replies && !has_reactions,
                CastPersonaChatBehavior::NoReply => !has_replies && !has_reactions,
                CastPersonaChatBehavior::Emoji => !has_replies && has_reactions,
                CastPersonaChatBehavior::Cycle => has_replies || has_reactions,
            };
            if !content_valid
                || chat.replies.as_ref().is_some_and(|items| {
                    items.is_empty() || items.iter().any(|item| item.trim().is_empty())
                })
                || chat.reactions.as_ref().is_some_and(|items| {
                    items.is_empty() || items.iter().any(|item| item.trim().is_empty())
                })
            {
                return Err(BootstrapError::failed(format!(
                    "invalid cast chat behavior content: {name}"
                )));
            }
            if let Some(configured) = &chat.commands {
                let mut enabled = BTreeSet::new();
                match configured.scope {
                    CastPersonaCommandScope::Anyone | CastPersonaCommandScope::Owner => {}
                }
                if configured.enabled.is_empty()
                    || configured
                        .enabled
                        .iter()
                        .any(|command| !commands.contains_key(command) || !enabled.insert(command))
                {
                    return Err(BootstrapError::failed(format!(
                        "invalid cast chat command whitelist: {name}"
                    )));
                }
            }
            if let Some(triggers) = &chat.triggers {
                let mut phrases = BTreeSet::new();
                for trigger in triggers {
                    if trigger.phrase.trim().is_empty()
                        || !phrases.insert(&trigger.phrase)
                        || (trigger.reply.is_some() == trigger.reaction.is_some())
                        || trigger
                            .reply
                            .as_ref()
                            .is_some_and(|text| text.trim().is_empty())
                        || trigger
                            .reaction
                            .as_ref()
                            .is_some_and(|text| text.trim().is_empty())
                    {
                        return Err(BootstrapError::failed(format!(
                            "invalid cast chat trigger: {name}"
                        )));
                    }
                }
            }
        }
        if let Some(presence) = &persona.presence {
            match presence.behavior {
                CastPersonaPresenceBehavior::Flap => {}
            }
            crate::peer::parse_duration(&presence.online_for).map_err(BootstrapError::failed)?;
            crate::peer::parse_duration(&presence.offline_for).map_err(BootstrapError::failed)?;
        }
        if let Some(actions) = &persona.app_use {
            for action in actions {
                if action.app.trim().is_empty() || action.action.trim().is_empty() {
                    return Err(BootstrapError::failed(format!(
                        "invalid cast app action: {name}"
                    )));
                }
                crate::peer::parse_duration(&action.every).map_err(BootstrapError::failed)?;
            }
        }
    }
    Ok(())
}

fn cast_group_id(name: &str) -> String {
    format!("group-{}", name.to_lowercase().replace(' ', "-"))
}

fn cast_group_invite_id(group_id: &str, invitee: &str) -> String {
    format!("invite-{group_id}-{invitee}")
}

fn validate_cast_groups(world: &CastWorld) -> Result<(), BootstrapError> {
    let friendships: HashSet<_> = world
        .friends
        .iter()
        .map(|friend| {
            let mut pair = [friend.from.as_str(), friend.to.as_str()];
            pair.sort_unstable();
            pair
        })
        .collect();
    let mut ids = HashSet::new();
    for group in &world.groups {
        let id = cast_group_id(&group.name);
        if !ids.insert(id.clone()) {
            return Err(BootstrapError::failed(format!(
                "duplicate cast group id: {id}"
            )));
        }
        if !world.people.contains_key(&group.owner)
            || !GroupCard::new(
                group.name.clone(),
                Some(group.description.clone()),
                Some(group.accent),
            )
            .within_bounds()
        {
            return Err(BootstrapError::failed(format!(
                "invalid cast group: {}",
                group.name
            )));
        }
        let mut roster = HashSet::new();
        for name in group.members.iter().chain(&group.pending_invitees) {
            if !world.people.contains_key(name) || name == &group.owner || !roster.insert(name) {
                return Err(BootstrapError::failed(format!(
                    "invalid cast group roster: {}",
                    group.name
                )));
            }
            let mut pair = [group.owner.as_str(), name.as_str()];
            pair.sort_unstable();
            if !friendships.contains(&pair) {
                return Err(BootstrapError::failed(format!(
                    "cast group member is not a friend of its owner: {} and {name}",
                    group.owner
                )));
            }
        }
        UnixMillis::new(group.created_at).map_err(BootstrapError::failed)?;
    }
    Ok(())
}

fn cast_secret(label: &str) -> [u8; 32] {
    Sha256::digest(format!("haruspex-cast:{label}").as_bytes()).into()
}

struct NoSeedTraffic;

#[async_trait]
impl EffectExecutor for NoSeedTraffic {
    async fn execute(&self, effects: &[Effect]) -> Vec<EffectReport> {
        effects
            .iter()
            .map(|effect| {
                EffectReport::Executed(EffectReceipt {
                    effect_id: effect.id.clone(),
                    status: EffectStatus::Failed,
                })
            })
            .collect()
    }
}

fn cast_introduction(person: &CastPerson) -> Introduction {
    Introduction {
        name: person.name.clone(),
        bio: Some(person.bio.clone()),
        avatar: None,
        accent: Some(person.accent),
        message: None,
        via: None,
        vouched_by: None,
    }
}

fn cast_peer(person: &CastPerson) -> PeerKey {
    Ed25519Signer::from_seed(&cast_secret(&person.seed))
        .key()
        .clone()
}

fn cast_scope(local_peer: PeerKey, peer: PeerKey) -> SocialScope {
    SocialScope {
        local_peer,
        peers: vec![peer],
        record_kinds: vec![
            SocialRecordKind::SocialPolicy,
            SocialRecordKind::AppGrant,
            SocialRecordKind::FriendEdge,
            SocialRecordKind::PendingRequest,
            SocialRecordKind::OutboundRequest,
        ],
        group_ids: Vec::new(),
    }
}

fn ids(
    event_key: &str,
    kind: &str,
    peer: &PeerKey,
    request_id: &RequestId,
) -> Result<DecisionIds, BootstrapError> {
    decision_ids_for(
        event_key,
        kind,
        peer,
        request_id.as_str(),
        Some(&format!("seed-edge:{event_key}")),
    )
    .map_err(BootstrapError::failed)
}

async fn receive_seed_event(
    social: &SocialRuntime<'_>,
    local_peer: &PeerKey,
    remote: &Ed25519Signer,
    scope: &SocialScope,
    event: RelayEvent,
    now: UnixMillis,
    ids: &DecisionIds,
) -> Result<(), BootstrapError> {
    let binding = RelayOriginBinding::new(remote.key().clone(), local_peer.clone(), event.clone());
    let evidence = serde_json::to_vec(
        &remote.sign(&crate::social::statement_bytes(&binding).map_err(BootstrapError::failed)?),
    )
    .map_err(BootstrapError::failed)?;
    social
        .receive_direct(
            scope,
            remote.key(),
            RelayDelivery::new(local_peer.clone(), &evidence),
            event,
            now,
            ids,
        )
        .await
        .map_err(BootstrapError::failed)?;
    Ok(())
}

async fn seed_peer_index(
    store: &dyn SocialStore,
    local_peer: &PeerKey,
    peers: &[PeerKey],
    now: UnixMillis,
) -> Result<(), BootstrapError> {
    // peer core hydrates this index before it sends presence heartbeats.
    let id = crate::social::RecordId::new("peers").map_err(BootstrapError::failed)?;
    let mut tx = store.begin().await.map_err(BootstrapError::failed)?;
    let existing = tx
        .load_opaque("peer_core_index", &id, RecordLimits::DEFAULT)
        .await
        .map_err(BootstrapError::failed)?;
    let mut known = existing
        .as_ref()
        .filter(|record| record.deleted_at.is_none())
        .map(|record| serde_json::from_value::<HashSet<PeerKey>>(record.value.clone()))
        .transpose()
        .map_err(BootstrapError::failed)?
        .unwrap_or_default();
    known.extend(peers.iter().filter(|&peer| peer != local_peer).cloned());
    let mut serialized = known
        .iter()
        .map(|peer| peer.canonical_text().map_err(BootstrapError::failed))
        .collect::<Result<Vec<_>, _>>()?;
    serialized.sort_unstable();
    let revision = existing
        .as_ref()
        .map(|record| record.revision.checked_add(1))
        .unwrap_or(Some(0))
        .ok_or_else(|| BootstrapError::failed("peer index revision overflow"))?;
    let next = OpaqueSocialRecord::new(
        "peer_core_index".to_owned(),
        id.clone(),
        revision,
        now.get(),
        None,
        1,
        serde_json::Value::Array(
            serialized
                .into_iter()
                .map(serde_json::Value::String)
                .collect(),
        ),
    )
    .map_err(BootstrapError::failed)?;
    tx.compare_exchange_opaque(
        "peer_core_index",
        &id,
        existing.map(|record| record.revision),
        next,
        RecordLimits::DEFAULT,
    )
    .await
    .map_err(BootstrapError::failed)?;
    tx.commit().await.map_err(BootstrapError::failed)
}

async fn seed_social(
    seed: &CastSeed,
    social: Arc<dyn SocialStore>,
    material: &BootstrapMaterial,
    local_profile: &SenderProfile,
    clock: &Arc<dyn Clock>,
) -> Result<(), BootstrapError> {
    let store = social.as_ref();
    if seed
        .world
        .friends
        .iter()
        .any(|friend| !crate::social::valid_tag_list(&friend.tags))
    {
        return Err(BootstrapError::failed("invalid cast friend tags"));
    }
    validate_cast_groups(&seed.world)?;
    let local_person = &seed.world.people[&seed.name];
    let local_peer = material.identity.clone();
    let millis_per_day = 86_400_000;
    let now = UnixMillis::new(clock.now().get() / millis_per_day * millis_per_day)
        .map_err(BootstrapError::failed)?;
    let runtime = SocialRuntime::new(
        store,
        crate::social::Caller::new(super::super::core::PEER_CORE_APP),
    )
    .with_decisions(SocialServiceImpl::default().with_local_profile(local_profile.clone()))
    .with_executor(&NoSeedTraffic);
    let mut known = Vec::new();

    for friendship in &seed.world.friends {
        if friendship.from != seed.name && friendship.to != seed.name {
            continue;
        }
        let from = &seed.world.people[&friendship.from];
        let to = &seed.world.people[&friendship.to];
        let local_is_sender = friendship.from == seed.name;
        let remote_person = if local_is_sender { to } else { from };
        let remote_peer = cast_peer(remote_person);
        let remote_signer = Ed25519Signer::from_seed(&cast_secret(&remote_person.seed));
        let request_id = RequestId::new(format!("seed:{}:{}", friendship.from, friendship.to))
            .map_err(BootstrapError::failed)?;
        let event_key = format!("seed:{}:{}", friendship.from, friendship.to);
        let scope = cast_scope(local_peer.clone(), remote_peer.clone());
        known.push(remote_peer.clone());

        if local_is_sender {
            let sent = runtime
                .send_friend_request(
                    &crate::social::SendFriendRequestEvent {
                        to: remote_peer.clone(),
                        introduction: cast_introduction(local_person),
                    },
                    &scope,
                    now,
                    &ids(&event_key, "send_friend_request", &remote_peer, &request_id)?,
                )
                .await
                .map_err(BootstrapError::failed)?;
            if !matches!(
                sent.outcome,
                crate::social::SendFriendRequestOutcome::Sent { .. }
            ) {
                return Err(BootstrapError::failed(
                    "cast friendship request was not sent",
                ));
            }
            let deadline = sent
                .result
                .decision
                .delta
                .operations
                .iter()
                .find_map(|operation| match operation {
                    DeltaOperation::Upsert {
                        record: SocialRecord::OutboundRequest(request),
                    } => request.body.expires_at,
                    _ => None,
                })
                .ok_or_else(|| BootstrapError::failed("cast request has no deadline"))?;
            receive_seed_event(
                &runtime,
                &local_peer,
                &remote_signer,
                &scope,
                RelayEvent::Outcome(FriendRequestOutcomeEvent {
                    request_id: request_id.clone(),
                    from: remote_peer.clone(),
                    resolved_by: remote_peer.clone(),
                    outcome: FriendOutcome::Accepted,
                    resolved_at: now,
                    request_deadline: Some(deadline),
                    profile: Some(crate::social::FriendOutcomeProfile {
                        name: remote_person.name.clone(),
                        bio: Some(remote_person.bio.clone()),
                        accent: Some(remote_person.accent),
                    }),
                }),
                now,
                &ids(
                    &event_key,
                    "friend_request_outcome",
                    &cast_peer(remote_person),
                    &request_id,
                )?,
            )
            .await?;
        } else {
            let expires_at = calculate_friend_request_deadline(
                now,
                Some(now),
                None,
                None,
                i64::from(crate::social::SocialPolicy::default().relay.ttl_days),
            )
            .map_err(BootstrapError::failed)?;
            receive_seed_event(
                &runtime,
                &local_peer,
                &remote_signer,
                &scope,
                RelayEvent::Request(IncomingFriendRequest {
                    request_id: request_id.clone(),
                    from: remote_peer.clone(),
                    introduction: cast_introduction(from),
                    sent_at: Some(now),
                    expires_at: Some(expires_at),
                    relayed_by: None,
                    source: RequestSource::Direct,
                }),
                now,
                &ids(
                    &event_key,
                    "incoming_friend_request",
                    &remote_peer,
                    &request_id,
                )?,
            )
            .await?;
            runtime
                .resolve_request(
                    &scope,
                    &remote_peer,
                    &request_id,
                    FriendOutcome::Accepted,
                    now,
                    &ids(&event_key, "resolve_request", &remote_peer, &request_id)?,
                )
                .await
                .map_err(BootstrapError::failed)?;
        }
        for tag in &friendship.tags {
            runtime
                .add_tag(&remote_peer, tag, &scope, now)
                .await
                .map_err(BootstrapError::failed)?;
        }
    }

    for request in &seed.world.requests {
        if request.from != seed.name && request.to != seed.name {
            continue;
        }
        let from = &seed.world.people[&request.from];
        let to = &seed.world.people[&request.to];
        let local_is_sender = request.from == seed.name;
        let remote_person = if local_is_sender { to } else { from };
        let remote_peer = cast_peer(remote_person);
        let remote_signer = Ed25519Signer::from_seed(&cast_secret(&remote_person.seed));
        let request_id = RequestId::new(format!("seed:{}:{}", request.from, request.to))
            .map_err(BootstrapError::failed)?;
        let event_key = format!("seed:{}:{}", request.from, request.to);
        let scope = cast_scope(local_peer.clone(), remote_peer.clone());
        known.push(remote_peer.clone());

        if local_is_sender {
            runtime
                .send_friend_request(
                    &crate::social::SendFriendRequestEvent {
                        to: remote_peer.clone(),
                        introduction: cast_introduction(local_person),
                    },
                    &scope,
                    now,
                    &ids(&event_key, "send_friend_request", &remote_peer, &request_id)?,
                )
                .await
                .map_err(BootstrapError::failed)?;
        } else {
            let expires_at = calculate_friend_request_deadline(
                now,
                Some(now),
                None,
                None,
                i64::from(crate::social::SocialPolicy::default().relay.ttl_days),
            )
            .map_err(BootstrapError::failed)?;
            receive_seed_event(
                &runtime,
                &local_peer,
                &remote_signer,
                &scope,
                RelayEvent::Request(IncomingFriendRequest {
                    request_id: request_id.clone(),
                    from: remote_peer.clone(),
                    introduction: cast_introduction(from),
                    sent_at: Some(now),
                    expires_at: Some(expires_at),
                    relayed_by: None,
                    source: RequestSource::Direct,
                }),
                now,
                &ids(
                    &event_key,
                    "incoming_friend_request",
                    &remote_peer,
                    &request_id,
                )?,
            )
            .await?;
        }
    }

    let mut tx = store.begin().await.map_err(BootstrapError::failed)?;
    let device = Ed25519Signer::from_seed(&material.key);
    for row in seed
        .world
        .ignored
        .iter()
        .filter(|row| row.owner == seed.name)
    {
        if let Err(error) = super::super::core::write_ignored_identity(
            tx.as_mut(),
            &cast_peer(&seed.world.people[&row.requester]),
            device.key(),
            clock.now(),
        )
        .await
        {
            tx.rollback().await;
            return Err(BootstrapError::failed(error));
        }
    }
    tx.commit().await.map_err(BootstrapError::failed)?;
    seed_peer_index(store, &local_peer, &known, now).await?;
    let groups = seed
        .world
        .groups
        .iter()
        .filter(|group| {
            group.owner == seed.name
                || group.members.contains(&seed.name)
                || group.pending_invitees.contains(&seed.name)
        })
        .map(|group| -> Result<_, BootstrapError> {
            let group_id = cast_group_id(&group.name);
            let membership = if group.members.contains(&seed.name) {
                Some(SeedGroupMembership {
                    invite_id: cast_group_invite_id(&group_id, &seed.name),
                    status: SeedGroupMembershipStatus::Member,
                })
            } else if group.pending_invitees.contains(&seed.name) {
                Some(SeedGroupMembership {
                    invite_id: cast_group_invite_id(&group_id, &seed.name),
                    status: SeedGroupMembershipStatus::Pending,
                })
            } else {
                None
            };
            Ok(SeedGroupRecord {
                group_id: group_id.clone(),
                card: GroupCard {
                    created_at: Some(
                        UnixMillis::new(group.created_at).map_err(BootstrapError::failed)?,
                    ),
                    ..GroupCard::new(
                        group.name.clone(),
                        Some(group.description.clone()),
                        Some(group.accent),
                    )
                },
                owner: cast_peer(&seed.world.people[&group.owner]),
                members: group
                    .members
                    .iter()
                    .map(|name| cast_peer(&seed.world.people[name]))
                    .collect(),
                pending: group
                    .pending_invitees
                    .iter()
                    .map(|name| {
                        (
                            cast_group_invite_id(&group_id, name),
                            cast_peer(&seed.world.people[name]),
                        )
                    })
                    .collect(),
                membership,
                updated_at: UnixMillis::new(group.created_at).map_err(BootstrapError::failed)?,
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    seed_groups(store, &local_peer, &groups)
        .await
        .map_err(BootstrapError::failed)?;
    chat::seed_chats(seed, store, &material.key, now).await?;
    let inbox = SocialInboxStore::for_peer(social);
    for share in seed
        .world
        .shares
        .iter()
        .filter(|share| share.to == seed.name)
    {
        let item = InboxItemDelivery {
            source_item_id: share.id.clone(),
            kind: "share".into(),
            app: share.app.clone(),
            from: cast_peer(&seed.world.people[&share.from]),
            to: vec![local_peer.clone()],
            summary: InboxSummary::new(&share.title),
            offer: None,
            open: vec![share.payload_ref.clone()],
            actions: vec![InboxAction::Open, InboxAction::Dismiss],
            expires_at: now.get() + 30 * 86_400_000,
            ext: Default::default(),
            extra: Default::default(),
        };
        receive_local(&item, now.get(), &inbox, &local_peer)
            .await
            .map_err(|error| {
                BootstrapError::failed(format!("could not seed share {}: {error:?}", share.id))
            })?;
    }
    Ok(())
}

fn profile(
    material: &BootstrapMaterial,
) -> Result<(SenderProfile, BootstrapSettings), BootstrapError> {
    match &material.origin {
        BootstrapOrigin::Created { profile } => Ok((
            SenderProfile {
                name: profile.name.clone(),
                bio: profile.bio.clone(),
                avatar: profile.avatar.clone(),
                accent: profile.accent,
            },
            // the first-run answers are stored by `create_identity` through `settings_update`.
            BootstrapSettings::default(),
        )),
        BootstrapOrigin::Linked { bundle } => {
            let card = bundle
                .profile
                .clone()
                .map(|profile| {
                    serde_json::from_value::<ContactProfile>(serde_json::Value::Object(profile))
                })
                .transpose()
                .map_err(BootstrapError::failed)?;
            let profile = card.map_or(
                SenderProfile {
                    name: String::new(),
                    bio: None,
                    avatar: None,
                    accent: None,
                },
                |card| SenderProfile {
                    name: card.name,
                    bio: card.bio,
                    avatar: card.avatar,
                    accent: card.accent,
                },
            );
            let settings = bundle.settings.as_ref();
            let reachability = settings
                .and_then(|settings| settings.get("reachability"))
                .cloned()
                .map(serde_json::from_value)
                .transpose()
                .map_err(BootstrapError::failed)?;
            let presence_audience = settings
                .and_then(|settings| settings.get("audience"))
                .map(crate::social::parse_presence_audience);
            Ok((
                profile,
                BootstrapSettings {
                    reachability,
                    presence_audience,
                    requests: None,
                },
            ))
        }
    }
}

#[path = "iroh_chat.rs"]
mod chat;

#[cfg(all(test, feature = "test-utils"))]
#[path = "iroh_tests.rs"]
mod tests;
