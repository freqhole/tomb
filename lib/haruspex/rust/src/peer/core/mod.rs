//! direct peer orchestration over host ports and the social service. no transport adapter or
//! persistence implementation is required; remove with the peer facade, not the engine.

mod devices;
mod frame;
pub(crate) mod groups;
mod inbound;
mod limits;
mod outbound;
mod presence;
mod profile;
pub(super) mod proof;
mod reachability;
mod relay;
mod settings;
#[cfg(test)]
mod tests;
mod timers;

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex, Weak},
};

use tokio::{runtime::Handle, sync::Mutex as AsyncMutex, task::JoinSet};

use crate::{
    identity::{Ed25519Signer, PeerKey, Signature},
    relay::{RelayPolicy, RelayStore},
    social::{
        Caller, LimitReached, PresenceAudience, ProfilePolicy, Reachability, SenderProfile,
        SocialError, SocialLimitCounts, SocialLimits, SocialRecordKind, SocialRuntime, SocialScope,
        SocialServiceImpl, SocialSnapshot, SocialStore,
    },
};

use super::{
    avatar::{AvatarStore, MemoryAvatarStore},
    Cancel, Clock, DialError, IdSource, Transport,
};

pub use devices::link::host::{
    LinkBundleImport, LinkHost, LinkHostError, LinkHostOptions, LinkHostResult, LinkOfferOptions,
    NewDeviceLink,
};
pub(super) use devices::link::words as link_words;
pub use devices::link::{DeviceLinkApproval, DeviceLinkError, PeerDeviceLink};
pub use devices::sync::{DevicePlatform, PeerSyncOptions};
pub use devices::{DeviceChangeRefusal, PeerDeviceOptions};
pub use groups::{GroupCreateOptions, GroupError, GroupErrorCode, PeerGroupsSnapshot};
pub use profile::{AvatarView, PeerProfile, ProfilePatch, ProfileUpdateError};
pub use reachability::version::VersionNotice;
pub use settings::{
    PeerSettings, RequestsAnswer, SettingLock, SettingLocks, SettingName, SettingsPatch,
};

pub const PEER_CORE_APP: &str = "haruspex.peer-core";

pub trait PeerSigner: Send + Sync {
    fn key(&self) -> &PeerKey;
    fn sign(&self, statement: &[u8]) -> Result<Signature, PeerError>;
}

impl PeerSigner for Ed25519Signer {
    fn key(&self) -> &PeerKey {
        self.key()
    }

    fn sign(&self, statement: &[u8]) -> Result<Signature, PeerError> {
        Ok(self.sign(statement))
    }
}

#[non_exhaustive]
pub struct PeerOptions {
    pub identity: SenderProfile,
    pub store: Arc<dyn SocialStore>,
    pub transport: Arc<dyn Transport>,
    pub signer: Arc<dyn PeerSigner>,
    pub clock: Arc<dyn Clock>,
    pub ids: Arc<dyn IdSource>,
    pub reachability: Reachability,
    pub initial_audience: PresenceAudience,
    pub setting_locks: SettingLocks,
    pub relay: Option<PeerRelayOptions>,
    pub devices: Option<PeerDeviceOptions>,
    /// the local picture store; use a separate store for each peer.
    pub avatar_store: Arc<dyn AvatarStore>,
    /// app namespaces and the audiences they may be disclosed to.
    pub profile_disclosure: Option<ProfilePolicy>,
    /// the self-reported app release exchanged in hello and hello-ok.
    pub agent: Option<crate::version::AgentInfo>,
    /// the app's receiving policy. without one, a peer's release never gates an operation.
    pub version_policy: Option<crate::version::VersionPolicy>,
    /// called after a command, an inbound stream or a timer may have changed the snapshot. it can
    /// fire more than once per change and is not coalesced; keep it cheap and non-blocking (emit an
    /// event, then read `snapshot` elsewhere).
    pub on_change: Option<ChangeHook>,
    /// the app's limits over the defaults, built with `SocialLimits::resolve` so each value is
    /// kept within its policy floor and ceiling. the effective limits are in `snapshot.limits`.
    pub limits: SocialLimits,
}

pub type ChangeHook = Arc<dyn Fn() + Send + Sync>;

#[derive(Clone)]
pub struct PeerRelayOptions {
    pub store: Arc<dyn RelayStore>,
    pub policy: RelayPolicy,
    pub relays: Vec<PeerKey>,
}

impl PeerRelayOptions {
    pub fn new(store: Arc<dyn RelayStore>) -> Self {
        Self {
            store,
            policy: RelayPolicy::default(),
            relays: Vec::new(),
        }
    }
}

impl PeerOptions {
    pub fn new(
        identity: SenderProfile,
        store: Arc<dyn SocialStore>,
        transport: Arc<dyn Transport>,
        signer: Arc<dyn PeerSigner>,
        clock: Arc<dyn Clock>,
        ids: Arc<dyn IdSource>,
    ) -> Self {
        Self {
            identity,
            store,
            transport,
            signer,
            clock,
            ids,
            reachability: Reachability::default(),
            initial_audience: PresenceAudience::default(),
            setting_locks: SettingLocks::default(),
            relay: None,
            devices: None,
            avatar_store: Arc::new(MemoryAvatarStore::default()),
            profile_disclosure: None,
            agent: None,
            version_policy: None,
            on_change: None,
            limits: SocialLimits::default(),
        }
    }
}

#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum PeerError {
    #[error("{0}")]
    Invalid(&'static str),
    #[error("profile not changed: {}", .0.code())]
    InvalidProfile(#[from] ProfileUpdateError),
    #[error("{setting} is set by the app: {reason}")]
    SettingLocked {
        setting: settings::SettingName,
        reason: String,
    },
    #[error(transparent)]
    ProfileDisclosure(#[from] crate::social::ProfileDisclosureError),
    #[error("cannot add peer: {0:?}")]
    Refused(crate::social::SendRefusal),
    /// the command would grow a collection past its limit; nothing was written or sent.
    #[error(transparent)]
    LimitReached(#[from] LimitReached),
    #[error(transparent)]
    Social(#[from] SocialError),
    #[error(transparent)]
    Codec(#[from] crate::protocol::CodecError),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Store(#[from] crate::error::StoreError),
    #[error(transparent)]
    Dial(#[from] DialError),
    #[error(transparent)]
    Device(#[from] crate::devices::DeviceOpError),
    #[error(transparent)]
    DeviceChange(#[from] DeviceChangeRefusal),
    #[error(transparent)]
    DeviceLink(#[from] DeviceLinkError),
    #[error(transparent)]
    LinkHost(#[from] LinkHostError),
}

impl From<crate::social::SocialStoreError> for PeerError {
    fn from(error: crate::social::SocialStoreError) -> Self {
        Self::Social(error.into())
    }
}

#[derive(Debug, Clone)]
#[non_exhaustive]
pub struct PeerFinding {
    pub code: &'static str,
    pub detail: String,
}

#[non_exhaustive]
pub struct PeerSnapshot {
    /// the current display name of this peer.
    pub name: String,
    pub social: SocialSnapshot,
    pub findings: Vec<PeerFinding>,
    pub audience: PresenceAudience,
    pub reachability: Reachability,
    pub settings: PeerSettings,
    pub online: HashSet<PeerKey>,
    pub avatars: HashMap<PeerKey, AvatarView>,
    /// the pictures of owned and joined groups by hash.
    pub group_avatars: HashMap<String, AvatarView>,
    pub profile: PeerProfile,
    pub friend_profile_ext: HashMap<PeerKey, std::collections::BTreeMap<String, u64>>,
    /// each friend's status while it has not passed its `clearAt`.
    pub friend_status: HashMap<PeerKey, crate::social::ProfileStatus>,
    pub version_notices: HashMap<PeerKey, VersionNotice>,
    pub groups: PeerGroupsSnapshot,
    pub limits: PeerLimits,
    pub device_key: PeerKey,
    #[cfg(feature = "test-utils")]
    pub(crate) presence_transitions: Vec<(PeerKey, bool)>,
}

/// the limits in effect and how much of each is used; the same counts gate the commands.
#[derive(Debug, Clone, Copy, serde::Serialize)]
#[non_exhaustive]
pub struct PeerLimits {
    pub effective: SocialLimits,
    pub current: SocialLimitCounts,
}

pub struct PeerCore {
    inner: Arc<Context>,
    subscription: Cancel,
}

struct Context {
    options: PeerOptions,
    runtime: Handle,
    // settle each command before an eager reply can read its still-unapplied outbound record.
    state: AsyncMutex<State>,
    group_lock: AsyncMutex<()>,
    findings: Mutex<Vec<PeerFinding>>,
    inbound_budget: Mutex<reachability::Budget>,
    tasks: Mutex<JoinSet<()>>,
    relay_held: Mutex<HashSet<String>>,
    relay_pushes: Mutex<HashSet<PeerKey>>,
    relay_watch: Mutex<Option<Cancel>>,
    avatar_exchanges: Mutex<HashSet<PeerKey>>,
    weak: Weak<Self>,
    versions: reachability::version::Versions,
    directory: devices::Directory,
    sync: devices::sync::SyncState,
    link: Mutex<Option<PeerDeviceLink>>,
}

#[derive(Default)]
struct State {
    known: HashSet<PeerKey>,
    audience: PresenceAudience,
    reachability: Reachability,
    requests: Option<settings::RequestsAnswer>,
    hydrated: bool,
    timers: timers::Timers,
    presence: presence::Presence,
    rejected_avatars: HashSet<(PeerKey, String)>,
}

impl PeerCore {
    pub fn open(options: PeerOptions) -> Result<Self, PeerError> {
        if options.signer.key() != options.transport.self_key() {
            return Err(PeerError::Invalid("signer and transport keys do not match"));
        }
        let runtime = Handle::try_current()
            .map_err(|_| PeerError::Invalid("peer requires a Tokio runtime"))?;
        let reachability = options.reachability;
        let audience = options.initial_audience;
        let inner = Arc::new_cyclic(|weak| Context {
            options,
            runtime,
            state: AsyncMutex::new(State {
                reachability,
                audience,
                ..State::default()
            }),
            group_lock: AsyncMutex::new(()),
            findings: Mutex::default(),
            inbound_budget: Mutex::default(),
            tasks: Mutex::default(),
            relay_held: Mutex::default(),
            relay_pushes: Mutex::default(),
            relay_watch: Mutex::default(),
            avatar_exchanges: Mutex::default(),
            weak: weak.clone(),
            versions: reachability::version::Versions::default(),
            directory: devices::Directory::default(),
            sync: devices::sync::SyncState::default(),
            link: Mutex::default(),
        });
        let weak = Arc::downgrade(&inner);
        let subscription = inner
            .options
            .transport
            .on_stream(Arc::new(move |from, stream| {
                let ctx = weak.upgrade();
                Box::pin(async move {
                    if let Some(ctx) = ctx {
                        ctx.inbound(&from, stream.as_ref()).await;
                        ctx.changed();
                    } else {
                        stream.close();
                    }
                    Ok(())
                })
            }));
        inner.start_presence();
        inner.start_relay_watch();
        inner.start_sync();
        inner.start_status();
        Ok(Self {
            inner,
            subscription,
        })
    }

    pub async fn snapshot(&self) -> Result<PeerSnapshot, PeerError> {
        self.inner.ensure_hydrated().await?;
        let state = self.inner.state.lock().await;
        let mut findings = self.inner.findings.lock().unwrap().clone();
        if let Some(finding) = self.inner.inbound_budget.lock().unwrap().summary() {
            findings.push(finding);
        }
        if self
            .inner
            .device_set(self.inner.key())
            .await?
            .is_some_and(|set| {
                !set.devices
                    .iter()
                    .any(|entry| entry.status == crate::devices::DeviceStatus::Active)
            })
        {
            findings.push(PeerFinding {
                code: "device_conflict",
                detail: "a device conflict suspended all active devices".to_owned(),
            });
        }
        let social = self
            .inner
            .read(self.inner.scope(state.known.iter()))
            .await?;
        let profile = self.inner.own_profile().await?;
        let groups = groups::snapshot(
            self.inner.options.store.as_ref(),
            self.inner.options.clock.now(),
        )
        .await?;
        let settings = settings::snapshot(&state, &social, &self.inner.options.setting_locks);
        let limits = PeerLimits {
            effective: self.inner.options.limits,
            current: limits::count(&social, &groups),
        };
        Ok(PeerSnapshot {
            name: profile.card.name.clone(),
            avatars: self.inner.avatar_views(&social, &profile.card).await?,
            group_avatars: self.inner.group_avatar_views().await?,
            friend_profile_ext: self.inner.friend_ext_versions(&social).await?,
            friend_status: self.inner.friend_statuses(&social).await?,
            version_notices: self.inner.versions.notices(),
            groups,
            limits,
            device_key: self.inner.options.signer.key().clone(),
            profile,
            social,
            findings,
            audience: state.audience,
            reachability: state.reachability,
            settings,
            online: state.presence.online(),
            #[cfg(feature = "test-utils")]
            presence_transitions: state.presence.transitions.clone(),
        })
    }

    /// waits for timer work; the host transport is responsible for draining its own streams.
    pub async fn idle(&self) -> Result<(), tokio::task::JoinError> {
        loop {
            let mut tasks = std::mem::take(&mut *self.inner.tasks.lock().unwrap());
            if tasks.is_empty() {
                return Ok(());
            }

            while let Some(result) = tasks.join_next().await {
                result?;
            }
        }
    }

    /// stops inbound work and closes the transport.
    pub async fn shutdown(&self) -> std::io::Result<()> {
        if let Some(link) = self.device_link() {
            link.cancel();
        }
        self.subscription.cancel();
        self.inner.tasks.lock().unwrap().abort_all();
        self.inner.options.transport.shutdown().await
    }

    #[cfg(feature = "test-utils")]
    pub(crate) async fn remember_scenario_peer(&self, peer: &PeerKey) -> Result<(), PeerError> {
        self.inner.ensure_hydrated().await?;
        let mut state = self.inner.state.lock().await;
        self.inner.remember(&mut state, peer.clone()).await
    }
}

impl Drop for PeerCore {
    fn drop(&mut self) {
        if let Some(link) = self.device_link() {
            link.cancel();
        }
        self.subscription.cancel();
        self.inner.tasks.lock().unwrap().abort_all();
    }
}

impl Context {
    pub(super) async fn ensure_hydrated(&self) -> Result<(), PeerError> {
        let mut state = self.state.lock().await;
        if state.hydrated {
            return Ok(());
        }
        let stored = settings::load(self.options.store.as_ref()).await?;
        state.known.extend(stored.peers);
        if let Some(reachability) = stored.reachability {
            state.reachability = reachability;
        }
        if let Some(audience) = stored.audience {
            state.audience = audience;
        }
        state.requests = stored.requests;
        if let Some(lock) = &self.options.setting_locks.presence {
            state.audience = lock.value;
        }
        if let Some(lock) = &self.options.setting_locks.reachability {
            state.reachability = lock.value;
        }
        if let Some(lock) = &self.options.setting_locks.requests {
            state.requests = Some(lock.value);
            settings::project_request_answer_store(self, lock.value, self.options.clock.now())
                .await?;
        }
        self.sweep_avatars(&state).await?;
        state.hydrated = true;
        Ok(())
    }

    pub(super) async fn remember(&self, state: &mut State, peer: PeerKey) -> Result<(), PeerError> {
        if state.known.contains(&peer) {
            return Ok(());
        }
        settings::save_peer(
            self.options.store.as_ref(),
            &state.known,
            &peer,
            self.options.clock.now(),
        )
        .await?;
        state.known.insert(peer);
        Ok(())
    }

    fn key(&self) -> &PeerKey {
        self.options
            .devices
            .as_ref()
            .map_or_else(|| self.options.signer.key(), |devices| &devices.identity)
    }

    fn scope<'a>(&self, peers: impl IntoIterator<Item = &'a PeerKey>) -> SocialScope {
        SocialScope {
            local_peer: self.key().clone(),
            peers: peers.into_iter().cloned().collect(),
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

    async fn read(&self, scope: SocialScope) -> Result<SocialSnapshot, PeerError> {
        let mut tx = self.options.store.begin().await?;
        let result = tx.load(&scope).await;
        tx.rollback().await;
        Ok(result?)
    }

    fn social(&self) -> SocialRuntime<'_> {
        SocialRuntime::new(self.options.store.as_ref(), Caller::new(PEER_CORE_APP))
            .with_decisions(
                SocialServiceImpl::default().with_local_profile(self.options.identity.clone()),
            )
            .with_executor(self)
    }

    fn changed(&self) {
        if let Some(hook) = &self.options.on_change {
            hook();
        }
    }

    /// notifies when dropped, so a command reports on every return path after its state lock.
    fn changed_on_return(&self) -> ChangedOnReturn<'_> {
        ChangedOnReturn(self)
    }

    fn finding(&self, code: &'static str, detail: impl ToString) {
        self.findings.lock().unwrap().push(PeerFinding {
            code,
            detail: detail.to_string(),
        });
    }
}

struct ChangedOnReturn<'a>(&'a Context);

impl Drop for ChangedOnReturn<'_> {
    fn drop(&mut self) {
        self.0.changed();
    }
}
