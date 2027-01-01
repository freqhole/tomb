mod access;
mod app_data;
#[cfg(feature = "backup")]
mod backup;
mod chat;
mod devices;
mod faults;
mod groups;
mod link;
mod probe;
mod sync;

pub(crate) use access::pending_knocks;
#[cfg(all(test, feature = "iroh"))]
pub(crate) use access::FixtureResourceHost;

use std::{
    collections::BTreeMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex as SyncMutex,
    },
};

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio::sync::Mutex;

use crate::{
    friend::FriendStatus as EdgeStatus,
    identity::{PeerKey, Signature},
    inbox::{AppEntry, InboxStore, SocialInboxStore},
    peer::{
        avatar::MemoryAvatarStore, Clock, IdSource, LinkHost, OutboxDelivery, OutboxDraft,
        OutboxFailure, OutboxFilter, OutboxItem, OutboxKind, OutboxStatus, PeerChatOptions,
        PeerCore, PeerDeviceOptions, PeerError, PeerOptions, PeerRelayOptions, PeerSigner,
        ProfilePatch, RelayUse, SettingLocks, SettingsPatch, Transport, PEER_CORE_APP,
    },
    record::{Envelope, Enveloped, RecordLimits},
    relay::{MemoryRelayStore, RelayPolicy},
    social::{
        parse_presence_audience, request_apps, AppGrantBody, DeltaOperation, FriendRequestStatus,
        LimitReached, MemorySocialStore, OpaqueSocialRecord, PresenceAudience, ProfileAudience,
        ProfileDisclosureRule, ProfileField, ProfilePolicy, Reachability, RecordId, RequestId,
        Scope, ScopedVerb, SenderProfile, SocialDelta, SocialLimits, SocialRecord, SocialStore,
        UnixMillis, Verb, REQUEST_APPS_KEY,
    },
    version::{AgentInfo, VersionPolicy},
};

use super::{
    cast_by_key, cast_key, cast_member, cast_signer, CastName, Fields, FriendPresence,
    FriendStatus, FriendView, IncomingRequest, LoopbackNetwork, ManualClock, OutgoingRequest,
    ProbeView, Scenario, ScenarioEnv, ScenarioPeer, ScenarioReachability, ScenarioView, SeqIds,
};

pub struct CoreScenarioPeer {
    name: CastName,
    core: Mutex<Option<PeerCore>>,
    options: CoreOptions,
    network: LoopbackNetwork,
    probe: Mutex<Option<ProbeView>>,
    avatar_reply: Mutex<Option<Value>>,
    /// the last group picture this peer's probe asked for: "picture", "none" or "silent".
    group_avatar_reply: Mutex<Option<Value>>,
    profile_reply: Mutex<Option<Value>>,
    relay_reply: Mutex<Option<Value>>,
    device_world: Arc<devices::DeviceWorld>,
    #[cfg(feature = "backup")]
    backup_stash: Arc<SyncMutex<backup::Stash>>,
    link_world: Arc<BTreeMap<CastName, Mutex<Option<LinkHost>>>>,
    sync_totals: Option<sync::SyncTotals>,
    /// the last page `pageMessages` read, for the chat view and a `next` cursor.
    chat_page: Mutex<Option<crate::peer::ChatPage>>,
    app_data: app_data::Received,
}

struct CoreOptions {
    identity: SenderProfile,
    store: Arc<dyn SocialStore>,
    transport: Arc<dyn Transport>,
    signer: Arc<dyn PeerSigner>,
    clock: Arc<dyn Clock>,
    ids: Arc<dyn IdSource>,
    reachability: Reachability,
    relay: PeerRelayOptions,
    avatars: Arc<MemoryAvatarStore>,
    agent: Option<AgentInfo>,
    version_policy: Option<VersionPolicy>,
    devices: Option<PeerDeviceOptions>,
    setting_locks: SettingLocks,
    limits: SocialLimits,
    sync_fixture: bool,
    network: LoopbackNetwork,
    outbox_failures: Arc<SyncMutex<Vec<OutboxFailure>>>,
    /// set by the change hook; `markNotified` clears it so a step can ask whether subscribers heard.
    notified: Arc<AtomicBool>,
    /// the seal and carrier of a sealed chat world; `None` keeps chat `unavailable`.
    chat: Option<PeerChatOptions>,
    chat_world: Arc<chat::ChatWorld>,
    app_extensions: Arc<access::FixtureExtensions>,
    knock_store: Arc<crate::knock::MemoryKnockStore>,
    resource_host: Option<Arc<access::FixtureResourceHost>>,
    disclosed_apps: Vec<String>,
    wipes: Arc<CountWipes>,
}

/// the host wipe port: counts calls; the scenario reads the count after `eraseDevice`.
#[derive(Default)]
struct CountWipes(std::sync::atomic::AtomicUsize);

#[async_trait]
impl crate::peer::WipePort for CountWipes {
    async fn wipe(&self) -> std::io::Result<()> {
        self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(())
    }
}

struct ScenarioOutbox {
    network: LoopbackNetwork,
    local: PeerKey,
}

#[async_trait]
impl OutboxKind for ScenarioOutbox {
    fn retry_early_after_unreachable(&self) -> bool {
        true
    }

    async fn send(&self, item: &OutboxItem) -> OutboxDelivery {
        if self.network.is_online(&self.local) && self.network.is_online(&item.target) {
            OutboxDelivery::Accepted
        } else {
            OutboxDelivery::Retry("unreachable".into())
        }
    }
}

impl CoreOptions {
    fn open(&self) -> Result<PeerCore, PeerError> {
        let mut options = PeerOptions::new(
            self.identity.clone(),
            self.store.clone(),
            self.transport.clone(),
            self.signer.clone(),
            self.clock.clone(),
            self.ids.clone(),
        );
        options.devices = self.devices.clone();
        options.chat = self.chat.clone();
        options.app_extensions = Some(self.app_extensions.clone());
        options.knock_store = Some(self.knock_store.clone());
        options.resource_host = self
            .resource_host
            .clone()
            .map(|host| -> Arc<dyn crate::acl::ResourceHost> { host });
        options.wipe = Some(self.wipes.clone());
        self.configure(&mut options);
        let core = PeerCore::open(options)?;
        if self.chat.is_some() {
            self.chat_world.attach(self.signer.key(), &core);
        }
        core.register_outbox_kind(
            "test-request",
            Arc::new(ScenarioOutbox {
                network: self.network.clone(),
                local: self.signer.key().clone(),
            }),
        )?;
        Ok(core)
    }

    fn configure(&self, options: &mut PeerOptions) {
        options.reachability = self.reachability;
        options.setting_locks = self.setting_locks.clone();
        options.limits = self.limits;
        options.relay = Some(self.relay.clone());
        options.avatar_store = self.avatars.clone();
        options.agent = self.agent.clone();
        options.version_policy = self.version_policy.clone();
        let failures = self.outbox_failures.clone();
        options.on_outbox_failure = Some(Arc::new(move |failure| {
            failures.lock().unwrap().push(failure)
        }));
        let notified = self.notified.clone();
        options.on_change = Some(Arc::new(move || notified.store(true, Ordering::SeqCst)));
        options.profile_disclosure = Some(ProfilePolicy {
            disclosure: vec![ProfileDisclosureRule {
                audience: ProfileAudience::Friend,
                fields: std::iter::once("game".to_owned())
                    .chain(self.disclosed_apps.clone())
                    .map(ProfileField::Ext)
                    .collect(),
            }],
        });
        if self.sync_fixture {
            options.initial_audience = PresenceAudience::Nobody;
        }
    }
}

struct CastSigner(CastName);

impl PeerSigner for CastSigner {
    fn key(&self) -> &PeerKey {
        cast_key(self.0)
    }

    fn sign(&self, statement: &[u8]) -> Result<Signature, PeerError> {
        Ok(cast_signer(self.0).sign(statement))
    }
}

pub async fn build_peer_world(
    scenario: &Scenario,
) -> Result<ScenarioEnv<CoreScenarioPeer>, String> {
    build_world(scenario, false).await
}

/// the same world with chat sealed by the real seal manager (memory store) on every peer, the
/// ciphertext carried over the loopback network; tickets are exchanged up front by the harness.
#[cfg(feature = "seal")]
pub async fn build_sealed_peer_world(
    scenario: &Scenario,
) -> Result<ScenarioEnv<CoreScenarioPeer>, String> {
    build_world(scenario, true).await
}

async fn build_world(
    scenario: &Scenario,
    sealed: bool,
) -> Result<ScenarioEnv<CoreScenarioPeer>, String> {
    let clock = ManualClock::default();
    let network = LoopbackNetwork::default();
    network.tap();
    let chat_world = Arc::new(chat::ChatWorld::new(&network, sealed));
    let mut disclosed_apps = BTreeMap::<CastName, Vec<String>>::new();
    for (&name, setup) in scenario.peers.iter().flatten() {
        let apps = disclosed_apps.entry(name.identity()).or_default();
        apps.extend(setup.disclosed_apps.iter().cloned());
        apps.sort();
        apps.dedup();
    }
    let mut peers = Vec::new();
    let mut link_world = BTreeMap::new();
    let device_world = Arc::new(devices::DeviceWorld::build(scenario, clock.now()).await?);
    #[cfg(feature = "backup")]
    let backup_stash = Arc::new(SyncMutex::new(backup::Stash::default()));
    let sync_totals = scenario
        .peers
        .iter()
        .flat_map(|peers| peers.values())
        .any(|setup| setup.sync.is_some())
        .then(sync::SyncTotals::default);
    if sync_totals.is_some() {
        for &name in &scenario.cast {
            network.set_online(cast_key(name), false);
        }
    }
    for &name in &scenario.cast {
        let member = cast_member(name);
        let setup = scenario.peers.as_ref().and_then(|peers| peers.get(&name));
        let devices = device_world.options(name);
        let identity = devices
            .as_ref()
            .map_or(member.key, |options| &options.identity);
        let store = Arc::new(MemorySocialStore::new(identity.clone()).map_err(display)?);
        let relay_store = faults::relay_store(
            Arc::new(MemoryRelayStore::default()),
            setup.and_then(|setup| setup.alters),
        );
        let relay_policy = RelayPolicy::default();
        let grant = Enveloped::new(
            Envelope::new("peer-core-friends-grant", 1).map_err(display)?,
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
        )?;
        let mut tx = store.begin().await.map_err(display)?;
        let mut operations = vec![DeltaOperation::Upsert {
            record: SocialRecord::AppGrant(grant),
        }];
        operations.extend(sync::initial_edges(
            setup.and_then(|setup| setup.sync.as_ref()),
        ));
        tx.apply(SocialDelta {
            operations,
            ..SocialDelta::default()
        })
        .await
        .map_err(display)?;
        if let Some(apps) = disclosed_apps
            .get(&name.identity())
            .filter(|apps| !apps.is_empty())
        {
            let id = RecordId::new("peer_core_own_ext").map_err(display)?;
            let value = Value::Object(
                apps.iter()
                    .map(|app| (app.clone(), json!({"v": 1})))
                    .collect(),
            );
            let row = OpaqueSocialRecord::new(
                "peer_core_own_ext".into(),
                id.clone(),
                0,
                clock.now().get(),
                None,
                1,
                value,
            )
            .map_err(display)?;
            tx.compare_exchange_opaque("peer_core_own_ext", &id, None, row, RecordLimits::DEFAULT)
                .await
                .map_err(display)?;
        }
        tx.commit().await.map_err(display)?;
        if let Some(setup) = setup {
            let inbox = SocialInboxStore::for_peer(store.clone());
            for (id, app) in &setup.apps {
                let mut entry = AppEntry::new(id, app.name(), 1);
                let relay = app.relay().or_else(|| {
                    setup
                        .hosted_relay_apps
                        .as_ref()
                        .filter(|apps| apps.iter().any(|hosted| hosted == id))
                        .map(|_| name)
                });
                if let Some(relay) = relay {
                    entry.relay = Some(crate::inbox::AppRelay {
                        key: cast_key(relay).clone(),
                        provides: true,
                        checked_at: Some(
                            crate::social::UnixMillis::new(clock.now().get()).unwrap(),
                        ),
                    });
                }
                inbox
                    .register_app(&entry)
                    .await
                    .map_err(|error| format!("could not seed app {id}: {error:?}"))?;
            }
            if let Some(hosted) = &setup.hosted_relay_apps {
                for id in hosted {
                    if setup.apps.contains_key(id) {
                        continue;
                    }
                    let mut entry = AppEntry::new(id, id, 1);
                    entry.relay = Some(crate::inbox::AppRelay {
                        key: cast_key(name).clone(),
                        provides: true,
                        checked_at: Some(
                            crate::social::UnixMillis::new(clock.now().get()).unwrap(),
                        ),
                    });
                    inbox
                        .register_app(&entry)
                        .await
                        .map_err(|error| format!("could not seed relay app {id}: {error:?}"))?;
                }
            }
        }
        let chat = if sealed {
            Some(chat_world.options(name, identity).await?)
        } else {
            None
        };
        let knock_store = Arc::new(crate::knock::MemoryKnockStore::default());
        let resource_host = setup
            .map(|setup| {
                access::FixtureResourceHost::new(
                    &setup.resource_policies,
                    &setup.blocked_resources,
                    &setup.removed_resources,
                    knock_store.clone(),
                )
                .map(Arc::new)
            })
            .transpose()?;
        let options = CoreOptions {
            identity: SenderProfile {
                name: if sync_totals.is_some() {
                    "nancy"
                } else {
                    member.display_name
                }
                .to_owned(),
                bio: Some(
                    if sync_totals.is_some() {
                        "baseline"
                    } else {
                        member.bio
                    }
                    .to_owned(),
                ),
                avatar: None,
                accent: None,
            },
            store,
            transport: Arc::new(faults::Outgoing {
                transport: network.transport_for(member.key.clone()),
                faults: faults::Faults {
                    sends: setup.and_then(|setup| setup.sends),
                    request_attempts: Default::default(),
                    alters: setup.and_then(|setup| setup.alters),
                    wrong_avatar: name == CastName::Nancy
                        && scenario.name == "avatar-hash-mismatch-dropped",
                    delayed_avatar: (name == CastName::Nancy
                        && scenario.name == "avatar-replacement-keeps-old-bytes")
                        .then(|| clock.clone()),
                    previous: setup
                        .is_some_and(|setup| setup.previous == Some(true))
                        .then(|| (name, clock.clone())),
                    newer: setup.is_some_and(|setup| setup.newer == Some(true)),
                    group_version: setup
                        .and_then(|setup| setup.features.as_ref()?.get("groups").copied()),
                    sync_totals: sync_totals.clone(),
                },
            }),
            signer: Arc::new(CastSigner(name)),
            clock: Arc::new(sync::OffsetClock(
                clock.clone(),
                setup
                    .and_then(|setup| setup.sync.as_ref()?.clock_ahead_ms)
                    .map_or(0, |time| time.get()),
            )),
            ids: Arc::new(SeqIds::new(name.as_str())),
            reachability: match setup.and_then(|setup| setup.reachability) {
                None | Some(ScenarioReachability::Open) => Reachability::Open,
                Some(ScenarioReachability::Friends | ScenarioReachability::Default) => {
                    Reachability::Friends
                }
                Some(ScenarioReachability::Nobody) => Reachability::Nobody,
            },
            relay: PeerRelayOptions {
                store: relay_store,
                policy: relay_policy,
                hub: crate::relay::RelayHub::default(),
                hosted_apps: setup
                    .and_then(|setup| setup.hosted_relay_apps.clone())
                    .or_else(|| {
                        let apps: std::collections::BTreeSet<_> = scenario
                            .peers
                            .iter()
                            .flatten()
                            .flat_map(|(_, setup)| &setup.apps)
                            .filter(|(_, app)| app.relay() == Some(name))
                            .map(|(id, _)| id.clone())
                            .collect();
                        (!apps.is_empty()).then(|| apps.into_iter().collect())
                    }),
            },
            avatars: Arc::new(MemoryAvatarStore::default()),
            agent: setup.and_then(|setup| setup.agent.clone()),
            version_policy: scenario.policy.clone(),
            devices,
            setting_locks: setup.map_or_else(SettingLocks::default, |setup| setup.locks.clone()),
            limits: setup.and_then(|setup| setup.limits).unwrap_or_default(),
            sync_fixture: sync_totals.is_some(),
            network: network.clone(),
            outbox_failures: Arc::default(),
            notified: Arc::default(),
            chat,
            chat_world: chat_world.clone(),
            app_extensions: Arc::default(),
            knock_store,
            resource_host,
            disclosed_apps: disclosed_apps
                .get(&name.identity())
                .cloned()
                .unwrap_or_default(),
            wipes: Arc::default(),
        };
        if setup.is_some_and(|setup| setup.linked == Some(false)) && options.devices.is_some() {
            link_world.insert(name, Mutex::default());
        }
        let core = options.open().map_err(display)?;
        if setup
            .and_then(|setup| setup.sync.as_ref()?.edges)
            .is_some_and(|edges| edges > 0)
        {
            core.remember_scenario_peer(cast_key(CastName::Fritzi))
                .await
                .map_err(display)?;
        }
        peers.push((name, core, options));
    }
    let link_world = Arc::new(link_world);
    let peers = peers
        .into_iter()
        .map(|(name, core, options)| CoreScenarioPeer {
            name,
            core: Mutex::new(Some(core)),
            options,
            network: network.clone(),
            probe: Mutex::new(None),
            avatar_reply: Mutex::new(None),
            group_avatar_reply: Mutex::new(None),
            chat_page: Mutex::new(None),
            app_data: app_data::Received::default(),
            profile_reply: Mutex::new(None),
            relay_reply: Mutex::new(None),
            device_world: device_world.clone(),
            #[cfg(feature = "backup")]
            backup_stash: backup_stash.clone(),
            link_world: link_world.clone(),
            sync_totals: sync_totals.clone(),
        })
        .collect::<Vec<_>>();
    let world = ScenarioEnv::new(peers, clock, network.clone());
    if sync_totals.is_some() {
        world.settle().await.map_err(display)?;
        for &name in &scenario.cast {
            network.set_online(cast_key(name), true);
        }
    }
    Ok(world)
}

fn display(error: impl ToString) -> String {
    error.to_string()
}

/// a command's result against the step's `refused` object: every field it names must match.
/// how far an open outgoing request got, as the sender's friends list shows it (the ts projection
/// reports the same through `OutgoingFriendRequestView.delivery`).
fn request_delivery(status: &str, item: Option<&OutboxItem>) -> String {
    let Some(item) = item.filter(|_| status == "pending") else {
        return if status == "pending" {
            "sent"
        } else {
            "waiting"
        }
        .to_owned();
    };
    match (&item.status, item.last_error.as_deref()) {
        (OutboxStatus::Delivered, _) | (_, Some("relayed")) => "held",
        (_, Some("awaiting_outcome" | "expired")) => "waiting",
        (OutboxStatus::Pending | OutboxStatus::Waiting, None) => "sent",
        (OutboxStatus::Pending | OutboxStatus::Waiting | OutboxStatus::Failed, _) => "queued",
        (OutboxStatus::Cancelled, _) => "sent",
    }
    .to_owned()
}

fn refusal(result: Result<(), PeerError>, args: &Fields) -> Result<(), String> {
    let Some(refused) = args.get("refused") else {
        return result.map_err(display);
    };
    let actual = match &result {
        Ok(()) => json!({ "ok": true }),
        Err(PeerError::LimitReached(limited)) => limit_refusal(limited),
        Err(PeerError::Outbox(error)) => {
            json!({ "ok": false, "reason": error.code(), "detail": error.to_string() })
        }
        Err(error) => json!({ "ok": false, "detail": error.to_string() }),
    };
    match_refusal(refused, &actual)
}

fn limit_refusal(limited: &LimitReached) -> Value {
    json!({
        "ok": false,
        "reason": "limit_reached",
        "limit": limited.limit,
        "max": limited.max,
        "current": limited.current,
        "detail": limited.to_string(),
    })
}

fn match_refusal(refused: &Value, actual: &Value) -> Result<(), String> {
    let matched = actual["ok"] == false
        && refused.as_object().is_some_and(|fields| {
            fields
                .iter()
                .all(|(field, value)| actual.get(field) == Some(value))
        });
    if matched {
        Ok(())
    } else {
        Err(format!("expected refusal {refused}, got {actual}"))
    }
}

fn name_of(peer: &PeerKey) -> Result<String, String> {
    match cast_by_key(peer) {
        Some(member) => Ok(member.name.as_str().to_owned()),
        None => peer.canonical_text().map_err(display),
    }
}

impl CoreScenarioPeer {
    /// answers a bridge request envelope against this peer's open core.
    pub async fn bridge(&self, request: Value) -> Result<Value, String> {
        let core = self.core.lock().await;
        let core = core.as_ref().ok_or("peer is closed")?;
        Ok(crate::peer::bridge_handle(core, request).await)
    }

    /// the open core, for crate tests that reach past the bridge.
    #[cfg(all(test, feature = "seal"))]
    pub(crate) fn core_slot(&self) -> &Mutex<Option<PeerCore>> {
        &self.core
    }
}

#[async_trait]
impl ScenarioPeer for CoreScenarioPeer {
    fn name(&self) -> CastName {
        self.name
    }

    async fn run(&self, command: &str, args: &Fields) -> Result<(), String> {
        let mut core = self.core.lock().await;
        if matches!(command, "openLinkOffer" | "linkFromOffer" | "confirmLink") {
            return self.link_command(&mut core, command, args).await;
        }
        let core = core.as_ref().ok_or("peer is closed")?;
        if groups::is_group_command(command) {
            return self.group_command(core, command, args).await;
        }
        if chat::is_chat_command(command) {
            return self.chat_command(core, command, args).await;
        }
        #[cfg(feature = "backup")]
        if backup::is_backup_command(command) {
            return backup::command(&self.backup_stash, self.name, core, command, args).await;
        }
        let key = |field: &str| {
            let text = args
                .get(field)
                .and_then(Value::as_str)
                .ok_or_else(|| format!("unknown peer for {field}"))?;
            match CastName::ADDRESSES
                .into_iter()
                .find(|name| name.as_str() == text)
            {
                Some(name) => Ok(cast_key(name).clone()),
                None => PeerKey::parse(text).map_err(display),
            }
        };
        if access::is_command(command) {
            return self.access_command(core, command, args, key).await;
        }
        if app_data::is_command(command) {
            let local = self.options.signer.key();
            return self
                .app_data
                .command(core, &self.network, local, command, args, key)
                .await;
        }
        match command {
            "enqueueOutbox" | "retryOutbox" | "cancelOutbox" => {
                let id = args
                    .get("id")
                    .and_then(Value::as_str)
                    .ok_or("expected an outbox id")?;
                let result = match command {
                    "enqueueOutbox" => {
                        let expires_at = args
                            .get("ttlMs")
                            .and_then(Value::as_i64)
                            .map(|ttl| {
                                UnixMillis::new(self.options.clock.now().get().saturating_add(ttl))
                            })
                            .transpose()?;
                        core.outbox()
                            .enqueue(OutboxDraft {
                                id: id.into(),
                                kind: "test-request".into(),
                                target: key("to")?,
                                payload_ref: id.into(),
                                expires_at,
                            })
                            .await
                    }
                    "retryOutbox" => core.outbox().retry(id).await,
                    _ => core.outbox().cancel(id).await,
                };
                refusal(result.map(|_| ()), args)
            }
            "markNotified" => {
                self.options.notified.store(false, Ordering::SeqCst);
                Ok(())
            }
            "resendRequest" => {
                let page = core
                    .outbox()
                    .list(OutboxFilter {
                        kind: Some("friend-request".into()),
                        target: Some(key("to")?),
                        ..OutboxFilter::default()
                    })
                    .await
                    .map_err(display)?;
                let item = page.items.last().ok_or("no friend request to that peer")?;
                refusal(core.outbox().retry(&item.id).await.map(|_| ()), args)
            }
            "writeOwnAvatar" => {
                let mut picture = probe::PICTURE.to_owned();
                if let Some(bytes) = args.get("bytes") {
                    let prefix = "data:image/png;x;base64,";
                    let length = bytes
                        .as_u64()
                        .and_then(|n| usize::try_from(n).ok())
                        .filter(|&n| {
                            (prefix.len()..=crate::social::PROFILE_AVATAR_MAX_BYTES).contains(&n)
                        })
                        .ok_or("invalid avatar byte length")?;
                    picture = prefix.to_owned() + &"A".repeat(length - prefix.len());
                }
                core.profile_update(ProfilePatch {
                    avatar: Some(Some(picture)),
                    ..ProfilePatch::default()
                })
                .await
                .map_err(display)
            }
            "setProfile" => {
                let patch = serde_json::from_value(
                    args.get("patch").cloned().ok_or("profile patch required")?,
                )
                .map_err(display)?;
                let actual = match core.profile_update(patch).await {
                    Ok(()) => None,
                    Err(PeerError::InvalidProfile(error)) => Some(error.code()),
                    Err(error) => return Err(display(error)),
                };
                let expected = args.get("refused").and_then(Value::as_str);
                if actual != expected {
                    return Err(format!(
                        "expected profile refusal {expected:?}, got {actual:?}"
                    ));
                }
                Ok(())
            }
            // a relay hub that loses its data: everything it held is gone.
            "loseHeldItems" => {
                let end = UnixMillis::new(crate::social::MAX_UNIX_MILLIS).map_err(display)?;
                self.options
                    .relay
                    .store
                    .expire(end)
                    .await
                    .map_err(display)?;
                Ok(())
            }
            "probeProfile" => {
                let reply =
                    probe::profile(&self.network, self.options.signer.key(), &key("to")?).await?;
                *self.profile_reply.lock().await = Some(reply);
                Ok(())
            }
            "probeRelay" => {
                let mut message = args
                    .get("message")
                    .cloned()
                    .ok_or("probeRelay requires a message")?;
                if args.contains_key("target") {
                    message["target"] = json!(key("target")?);
                }
                let mut then = args.get("then").cloned();
                if let (Some(then), true) = (then.as_mut(), args.contains_key("thenTarget")) {
                    then["target"] = json!(key("thenTarget")?);
                }
                let reply = probe::relay(
                    &self.network,
                    self.options.signer.key(),
                    &key("to")?,
                    message,
                    then,
                )
                .await?;
                *self.relay_reply.lock().await = Some(reply);
                Ok(())
            }
            "probeAvatar" => {
                let reply =
                    probe::avatar(&self.network, self.options.signer.key(), &key("to")?).await?;
                *self.avatar_reply.lock().await = Some(reply);
                Ok(())
            }
            "probe" => {
                let result =
                    probe::send(&self.network, self.options.signer.key(), &key("to")?, args)
                        .await?;
                if result.replies != 0
                    && args.get("message").and_then(Value::as_str) == Some("device-link")
                {
                    self.finish_link_probe(args).await?;
                }
                *self.probe.lock().await = Some(result);
                Ok(())
            }
            "addFriend" => refusal(
                core.add_friend(
                    key(if args.contains_key("to") {
                        "to"
                    } else {
                        "peer"
                    })?,
                    args.get("introduction")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                )
                .await,
                args,
            ),
            "acceptRequest" | "declineRequest" | "ignoreRequest" => {
                let from = key("from")?;
                let snapshot = core.snapshot().await.map_err(display)?.social;
                let pending = snapshot
                    .pending_requests
                    .iter()
                    .find(|record| {
                        record.body.from.key == from
                            && record.body.status == FriendRequestStatus::Pending
                            && record.envelope.deleted_at.is_none()
                    })
                    .ok_or("no pending request from that peer")?;
                let id = RequestId::new(&pending.envelope.id).map_err(display)?;
                match command {
                    "acceptRequest" => refusal(core.accept_request(&from, &id).await, args),
                    "ignoreRequest" => core.ignore_request(&from, &id).await.map_err(display),
                    _ => core.decline_request(&from, &id).await.map_err(display),
                }
            }
            "block" => core.block(&key("peer")?).await.map_err(display),
            "unblock" => core.unblock(&key("peer")?).await.map_err(display),
            "remove" | "removeFriend" => {
                let delete = args.get("deleteConversation").and_then(Value::as_bool);
                core.remove_friend(&key("peer")?, delete.unwrap_or(true))
                    .await
                    .map_err(display)
            }
            "setAlias" => {
                let peer = key("peer")?;
                let alias = match args.get("alias") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(value)) => Some(value.as_str()),
                    _ => return Err("expected text".to_owned()),
                };
                core.set_alias(&peer, alias).await.map_err(display)
            }
            "addTag" | "removeTag" => {
                let peer = key("peer")?;
                let tag = args
                    .get("tag")
                    .and_then(Value::as_str)
                    .ok_or("expected text")?;
                if command == "addTag" {
                    refusal(core.add_tag(&peer, tag).await, args)
                } else {
                    core.remove_tag(&peer, tag).await.map_err(display)
                }
            }
            "setReachability" => {
                let reachability = serde_json::from_value(
                    args.get("reachability").cloned().unwrap_or(Value::Null),
                )
                .map_err(display)?;
                core.set_reachability(reachability).await.map_err(display)
            }
            "setPresenceAudience" => {
                let audience =
                    parse_presence_audience(args.get("audience").unwrap_or(&Value::Null));
                core.set_presence_audience(audience).await.map_err(display)
            }
            "registerApp" | "updateApp" | "removeApp" => {
                let apps = core.apps();
                let input = |key| args.get(key).cloned().unwrap_or(Value::Null);
                let id = || {
                    args.get("id")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                        .ok_or("app command requires id")
                };
                let result = match command {
                    "registerApp" => {
                        apps.register(serde_json::from_value(input("app")).map_err(display)?)
                            .await
                    }
                    "updateApp" => {
                        apps.update(
                            id()?,
                            serde_json::from_value(input("patch")).map_err(display)?,
                        )
                        .await
                    }
                    _ => apps.remove(id()?).await,
                };
                if let Some(refused) = args.get("refused") {
                    let actual = match result {
                        Ok(()) => json!({ "ok": true }),
                        Err(error) => {
                            let mut error = json!(error);
                            error["ok"] = json!(false);
                            error
                        }
                    };
                    match_refusal(refused, &actual)
                } else {
                    result.map_err(display)
                }
            }
            "updateSettings" => {
                let expected = args.get("refused").and_then(Value::as_str);
                let patch = match serde_json::from_value::<SettingsPatch>(
                    args.get("patch").cloned().unwrap_or(Value::Null),
                ) {
                    Ok(patch) => patch,
                    Err(_) if expected == Some("refused") => return Ok(()),
                    Err(error) => return Err(display(error)),
                };
                match core.settings_update(patch).await {
                    Ok(()) if expected.is_none() => Ok(()),
                    Ok(()) => Err(format!("expected {expected:?} settings refusal")),
                    Err(PeerError::SettingLocked { .. }) if expected == Some("locked") => Ok(()),
                    Err(error) => Err(display(error)),
                }
            }
            "setRelayUse" => {
                let app = args
                    .get("app")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing app".to_owned())?;
                let relay_use: RelayUse =
                    serde_json::from_value(args.get("use").cloned().unwrap_or(Value::Null))
                        .map_err(display)?;
                let result = core
                    .apps()
                    .set_relay_use(app, relay_use)
                    .await
                    .map_err(|error| error.to_string());
                if let Some(expected) = args.get("refused") {
                    let actual = match result {
                        Ok(()) => json!({ "ok": true }),
                        Err(error) => json!({
                            "ok": false,
                            "reason": "failed",
                            "detail": error.to_string(),
                        }),
                    };
                    match_refusal(expected, &actual)
                } else {
                    result.map_err(display)
                }
            }
            "hideAvatarFromFriends" => self.hide_avatar().await,
            _ if self.sync_totals.is_some() => self.sync_command(core, command, args).await,
            _ => self.device_command(core, command, args).await,
        }
    }

    async fn view(&self) -> Result<ScenarioView, String> {
        let core = self.core.lock().await;
        let Some(core) = core.as_ref() else {
            let mut view = ScenarioView::new("friends");
            self.link_view(None, &mut view).await;
            self.device_view(&mut view).await?;
            return Ok(view);
        };
        let snapshot = core.snapshot().await.map_err(display)?;
        let mut view = ScenarioView::new(match snapshot.audience {
            PresenceAudience::Friends => "friends",
            PresenceAudience::Everyone => "everyone",
            PresenceAudience::Nobody => "nobody",
        });
        self.link_view(Some(core), &mut view).await;
        view.connection = Some(snapshot.connection);
        if self.options.devices.is_some() {
            view.devices = Some(json!({ "retired": snapshot.retired }));
        }
        view.reachability = Some(
            match snapshot.reachability {
                Reachability::Open => "open",
                Reachability::Friends => "friends",
                Reachability::Nobody => "nobody",
            }
            .to_owned(),
        );
        view.settings = Some(serde_json::to_value(&snapshot.settings).map_err(display)?);
        view.apps = Some(core.apps().list().await.map_err(display)?);
        view.relay_puts = Some(
            self.network
                .tap()
                .lock()
                .unwrap()
                .iter()
                .filter_map(|frame| {
                    let message: Value = serde_json::from_slice(frame).ok()?;
                    if message["type"] != "haruspex:relay-put" {
                        return None;
                    }
                    let target = message["target"].as_str()?;
                    let target = PeerKey::parse(target)
                        .ok()
                        .and_then(|key| name_of(&key).ok())
                        .unwrap_or_else(|| target.to_owned());
                    Some(json!({ "app": message["app"], "target": target }))
                })
                .collect(),
        );
        view.limits = Some(serde_json::to_value(snapshot.limits).map_err(display)?);
        let now = self.options.clock.now().get();
        view.access = Some(access::view(&snapshot, now));
        if let Some(host) = &self.options.resource_host {
            let roles = host.roles().await;
            let mut resource_roles = serde_json::Map::new();
            for (resource, identity, role) in roles {
                let identity = PeerKey::parse(&identity).map_err(display)?;
                let identity = name_of(&identity)?;
                let resource_roles_for_app = resource_roles
                    .entry(resource.id)
                    .or_insert_with(|| json!({}));
                resource_roles_for_app
                    .as_object_mut()
                    .ok_or("invalid fixture resource role projection")?
                    .insert(identity, json!(role));
            }
            view.access
                .as_mut()
                .ok_or("access projection was not available")?["resourceRoles"] =
                json!(resource_roles);
        }
        let outbox_items = core
            .outbox()
            .list(OutboxFilter::default())
            .await
            .map_err(display)?
            .items;
        let items = outbox_items.iter().map(|item| {
                let mut value = json!({
                    "id": item.id, "kind": item.kind, "status": item.status, "target": name_of(&item.target)?,
                    "attempts": item.attempts, "nextInMs": item.next_attempt_at.map(|at| at.get() - now),
                });
                if let Some(error) = &item.last_error {
                    value["lastError"] = json!(error);
                }
                Ok(value)
            }).collect::<Result<Vec<_>, String>>()?;
        let failures: Vec<_> = self.options.outbox_failures.lock().unwrap().iter()
            .map(|failure| json!({ "id": failure.item.id, "kind": failure.kind, "action": failure.action }))
            .collect();
        view.outbox = Some(
            json!({ "pending": snapshot.outbox.pending, "failed": snapshot.outbox.failed, "items": items, "failures": failures }),
        );
        view.groups = groups::scenario_view(
            &snapshot.groups,
            &snapshot.group_avatars,
            &snapshot.social.local_peer,
            name_of,
        )?;
        if let Some(reply) = self.group_avatar_reply.lock().await.clone() {
            view.groups["avatarReply"] = reply;
        }
        let mut dials = BTreeMap::new();
        for (peer, count) in self.network.dials_from(self.options.signer.key()) {
            dials.insert(name_of(&peer)?, count);
        }
        view.dials = Some(dials);
        view.probe = self.probe.lock().await.clone();
        view.chat = Some(self.chat_view(core, &snapshot.chat).await?);
        #[cfg(feature = "backup")]
        {
            view.backup = Some(backup::view(&self.backup_stash, self.name, core).await?);
        }
        if self.options.devices.is_some() {
            view.presence_transitions = Some(
                snapshot
                    .presence_transitions
                    .iter()
                    .map(|(peer, online)| {
                        name_of(peer).map(|name| json!({"peer": name, "online": online}))
                    })
                    .collect::<Result<Vec<_>, _>>()?,
            );
        }
        view.avatar_reply = self.avatar_reply.lock().await.clone();
        view.profile_reply = self.profile_reply.lock().await.clone();
        view.relay_reply = self.relay_reply.lock().await.clone();
        let mut own = serde_json::to_value(&snapshot.profile).map_err(display)?;
        own["ext"] = json!(probe::ext_versions(&own["ext"]));
        view.profile = Some(own);
        if self.sync_totals.is_some() {
            self.sync_view(core, &snapshot.social.edges, &mut view)
                .await?;
        }
        let mut notices = Vec::with_capacity(snapshot.version_notices.len());
        for (peer, notice) in &snapshot.version_notices {
            let mut notice = serde_json::to_value(notice).map_err(display)?;
            notice["peer"] = json!(name_of(peer)?);
            notices.push(notice);
        }
        notices.sort_by(|left, right| left["peer"].as_str().cmp(&right["peer"].as_str()));
        view.version_notices = Some(notices);
        view.self_avatar_bytes = snapshot
            .avatars
            .get(
                self.options
                    .devices
                    .as_ref()
                    .map_or_else(|| self.options.signer.key(), |devices| &devices.identity),
            )
            .and_then(|view| view.avatar.as_ref())
            .map(String::len);
        view.requests_suppressed = Some(
            snapshot
                .findings
                .iter()
                .find(|finding| finding.code == "requests_suppressed")
                .and_then(|finding| finding.count)
                .unwrap_or_default(),
        );
        view.app_data = Some(self.app_data.view(&snapshot.findings));
        view.findings = snapshot
            .findings
            .into_iter()
            .map(|finding| finding.code.to_owned())
            .collect();
        view.invalid_avatar_count = Some(
            view.findings
                .iter()
                .filter(|code| *code == "avatar_invalid")
                .count(),
        );
        let mut mutual_friends = std::collections::HashMap::new();
        for (id, friends) in &snapshot.mutual_friends {
            let mut names = Vec::new();
            for key in friends {
                let edge =
                    snapshot.social.edges.iter().find(|edge| {
                        edge.deleted_at.is_none() && edge.peer_key.as_ref() == Some(key)
                    });
                let alias = edge.and_then(|edge| edge.alias.as_deref()).map(str::trim);
                let card = edge
                    .and_then(|edge| edge.card.as_ref())
                    .map(|card| card.name.trim());
                names.push(match alias.filter(|name| !name.is_empty()) {
                    Some(name) => name.to_owned(),
                    None => match card.filter(|name| !name.is_empty()) {
                        Some(name) => name.to_owned(),
                        None => name_of(key)?,
                    },
                });
            }
            names.sort();
            mutual_friends.insert(id.clone(), names);
        }
        for edge in snapshot
            .social
            .edges
            .into_iter()
            .filter(|edge| edge.deleted_at.is_none())
        {
            let Some(key) = edge.peer_key else { continue };
            let status = match edge.status {
                EdgeStatus::Accepted | EdgeStatus::Allowed => FriendStatus::Accepted,
                EdgeStatus::Blocked => FriendStatus::Blocked,
                _ => continue,
            };
            let peer_name = name_of(&key)?;
            let name = edge
                .card
                .as_ref()
                .map_or_else(|| peer_name.clone(), |card| card.name.clone());
            let mut friend = FriendView::new(peer_name, status);
            friend.name = Some(name);
            friend.alias = Some(edge.alias.clone());
            friend.tags = Some(edge.tags.clone());
            if !matches!(status, FriendStatus::Blocked) {
                friend.shared_groups = Some(groups::shared_groups(&snapshot.groups, &key));
                let ext = snapshot
                    .friend_profile_ext
                    .get(&key)
                    .into_iter()
                    .flatten()
                    .map(|(key, version)| format!("{key}:{version}"))
                    .collect::<Vec<_>>()
                    .join(",");
                view.cards.insert(
                    friend.peer.clone(),
                    json!({
                        "name": friend.name,
                        "bio": edge.card.as_ref().and_then(|card| card.bio.as_ref()),
                        "accent": edge.card.as_ref().and_then(|card| card.accent),
                        "ext": ext,
                        "status": snapshot.friend_status.get(&key),
                    }),
                );
                let avatar = snapshot.avatars.get(&key);
                view.avatars.insert(
                    friend.peer.clone(),
                    match avatar {
                        Some(view) if view.avatar_pending => json!("pending"),
                        view => json!(view.and_then(|view| view.avatar.as_ref()).map(String::len)),
                    },
                );
                friend.presence = Some(if snapshot.online.contains(&key) {
                    FriendPresence::Online
                } else if edge.last_seen_at.is_some() {
                    FriendPresence::Offline
                } else {
                    FriendPresence::Unknown
                });
                friend.last_seen = Some(
                    edge.last_seen_at
                        .map(crate::social::UnixMillis::new)
                        .transpose()
                        .map_err(display)?,
                );
            }
            view.friends.push(friend);
        }
        for record in snapshot
            .social
            .pending_requests
            .into_iter()
            .filter(|record| record.envelope.deleted_at.is_none())
        {
            view.requests.incoming.push(IncomingRequest {
                from: name_of(&record.body.from.key)?,
                status: record.body.status.as_str().to_owned(),
                expires_at: record.body.expires_at,
                relayed: record.body.relayed_by.is_some(),
                shared_apps: if record.body.relayed_by.is_some() {
                    None
                } else {
                    shared_apps(
                        &snapshot.registered_apps,
                        record.extra.get(REQUEST_APPS_KEY),
                    )
                },
                mutual_friends: mutual_friends
                    .get(record.envelope.id.as_str())
                    .filter(|names| !names.is_empty())
                    .cloned(),
            });
        }

        for record in snapshot
            .social
            .outbound_requests
            .into_iter()
            .filter(|record| record.envelope.deleted_at.is_none())
        {
            let status = record.body.status.as_str();
            let item = outbox_items.iter().find(|item| {
                item.kind == "friend-request" && item.payload_ref == record.envelope.id
            });
            view.requests.outgoing.push(OutgoingRequest {
                to: name_of(&record.body.to.key)?,
                // a decline is never shown to the sender: it stays an open request.
                status: if status == "rejected" {
                    "pending"
                } else {
                    status
                }
                .to_owned(),
                expires_at: record.body.expires_at,
                delivery: matches!(status, "pending" | "rejected")
                    .then(|| request_delivery(status, item)),
            });
        }
        view.notified = Some(self.options.notified.load(Ordering::SeqCst));
        view.friends.sort_by(|a, b| a.peer.cmp(&b.peer));
        view.requests.incoming.sort_by(|a, b| a.from.cmp(&b.from));
        let (open, handled) = view
            .requests
            .incoming
            .iter()
            .cloned()
            .partition(|row| row.status == "pending");
        view.requests.open = Some(open);
        view.requests.handled = Some(handled);
        view.requests.outgoing.sort_by(|a, b| a.to.cmp(&b.to));
        self.device_view(&mut view).await?;
        Ok(view)
    }

    async fn restart(&self) -> Result<(), String> {
        let mut core = self.core.lock().await;
        drop(core.take().ok_or("peer is closed")?);
        *core = Some(self.options.open().map_err(display)?);
        core.as_ref().unwrap().idle().await.map_err(display)?;
        Ok(())
    }

    async fn idle(&self) -> Result<(), String> {
        let core = self.core.lock().await;
        if let Some(core) = core.as_ref() {
            core.idle().await.map_err(display)?;
        }
        Ok(())
    }
}

fn shared_apps(registry: &[AppEntry], hint: Option<&Value>) -> Option<Value> {
    let claimed = request_apps(hint);
    let mut shared: Vec<_> = registry
        .iter()
        .filter(|entry| entry.is_discoverable() && claimed.contains(&entry.app.as_str()))
        .collect();
    shared.sort_unstable_by(|a, b| (&a.name, &a.app).cmp(&(&b.name, &b.app)));
    let more_count = shared.len().saturating_sub(3);
    (!shared.is_empty()).then(|| {
        let apps: Vec<_> = shared
            .into_iter()
            .take(3)
            .map(|entry| {
                let mut app = json!({"app": entry.app, "name": entry.name});
                if let Some(icon) = &entry.icon {
                    app["icon"] = json!(icon);
                }
                app
            })
            .collect();
        json!({"claim": "unverified", "moreCount": more_count, "apps": apps})
    })
}
