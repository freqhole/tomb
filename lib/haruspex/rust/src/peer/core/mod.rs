//! direct peer orchestration over host ports and the social service. no transport adapter or
//! persistence implementation is required; remove with the peer facade, not the engine.

mod access;
mod apps;
#[cfg(feature = "backup")]
mod backup;
mod chat;
mod devices;
mod frame;
pub(crate) mod groups;
mod inbound;
mod limits;
mod notifications;
mod outbound;
mod outbox;
mod presence;
mod profile;
pub(super) mod proof;
mod reachability;
mod relay;
mod retention;
#[cfg(feature = "seal")]
mod sealed;
#[cfg(feature = "world")]
pub(crate) mod seed_support {
    //! the storage and receive helpers the testing world needs to fill a seeded peer's stores;
    //! crate-internal, not public API.

    pub(crate) use super::chat::{chat_id, pair_thread, write_chat_history, ThreadRecord};
    pub(crate) use super::devices::sync::{write_chat_read, write_ignored_identity};
    pub(crate) use super::groups::{
        seed_groups, SeedGroupMembership, SeedGroupMembershipStatus, SeedGroupRecord,
    };
    pub(crate) use super::shares::receive_local;
    pub(crate) use super::PEER_CORE_APP;
}
mod settings;
pub(super) mod shares;
mod storage;
#[cfg(test)]
mod tests;
mod timers;
pub use groups::GroupInviteResult;

pub use outbox::{
    OutboxChangeHook, OutboxChanged, OutboxCounts, OutboxDelivery, OutboxDraft, OutboxError,
    OutboxFailure, OutboxFailureHook, OutboxFilter, OutboxItem, OutboxKind, OutboxPage,
    OutboxStatus, PeerOutbox, RetryPhase, RetrySchedule,
};

use std::{
    collections::{HashMap, HashSet},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex, Weak,
    },
};

use tokio::{runtime::Handle, sync::Mutex as AsyncMutex, task::JoinSet};
use tokio_util::sync::CancellationToken;

use crate::{
    identity::{Ed25519Signer, PeerKey, Signature},
    inbox::{
        read_model::{InboxCounts, NotificationPolicy, NotificationSink},
        AppEntry, InboxStore,
    },
    relay::{RelayPolicy, RelayStore},
    social::{
        Caller, LimitReached, PresenceAudience, ProfilePolicy, Reachability, SenderProfile,
        SocialError, SocialLimitCounts, SocialLimits, SocialRecordKind, SocialRuntime, SocialScope,
        SocialServiceImpl, SocialSnapshot, SocialStore,
    },
};

use super::{
    avatar::{AvatarStore, MemoryAvatarStore},
    Cancel, Clock, DialError, IdSource, Transport, TransportStatus,
};

pub use access::joined_apps::JoinedApp;
pub use access::{
    AppData, AppDataListener, AppExtensions, AppSend, ConsentAccess, ConsentRequest, ConsentScopes,
    InviteInput, InviteResult, KnockAnswer, KnockAnswerOptions, KnockError, KnockErrorCode,
    PeerAccess, PeerConsent, PeerInvites, ScopedError, ScopedPeer, APP_DATA_MAX_BYTES,
    APP_DATA_PER_SENDER_PER_MINUTE, APP_DATA_SUBSCRIBERS_PER_APP,
};
pub use apps::{AppError, AppRegistration, PeerApps};
#[cfg(feature = "backup")]
pub use backup::{
    open_backup, preview_backup, recover_from_backup, BackupCopies, BackupCopy, BackupCopyChanged,
    BackupCopyFound, BackupCopyState, BackupExportSummary, BackupFile, BackupImported,
    BackupPreview, BackupReason, ChatImport, ExportAvatar, OpenedBackup, PeerBackup,
    PeerBackupError, PrfUnavailable, Recovered, RecoveryCodeState, RecoveryCodeStatus,
    RestoreRefusal, RestoreRefused, WaitingPeople,
};
#[cfg(feature = "test-utils")]
pub(crate) use chat::chat_id;
#[cfg(feature = "seal")]
pub use chat::ManagedSeal;
#[cfg(any(test, feature = "test-utils"))]
pub(crate) use chat::{pair_thread, write_chat_history, ThreadRecord};
pub use chat::{
    CarrierReceipt, ChatCarrierEnvelope, ChatCursor, ChatDeleteScope, ChatDeletion, ChatEdited,
    ChatError, ChatErrorCode, ChatEvent, ChatListener, ChatMessageStatus, ChatPage, ChatReaction,
    ChatReceiver, ChatReply, ChatReplyState, ChatSendInput, Ciphertext, CiphertextCarrier,
    OpenedChat, OpenedItem, PeerChat, PeerChatOptions, PeerChatSnapshot, SealOutput, SealPort,
    SealStatus, SealedState, SealedThread, StoredChatMessage, ThreadSummary, CHAT_CONTENT_TYPE,
    CHAT_UNREAD_SCAN,
};
pub use devices::erase::{
    EraseNotice, EraseOutcome, EraseRecipient, EraseReport, EraseRetract, WipePort, ERASE_WINDOW_MS,
};
pub use devices::link::host::{
    LinkBundleImport, LinkHost, LinkHostError, LinkHostOptions, LinkHostResult, LinkOfferOptions,
    LinkRequestHook, NewDeviceLink,
};
pub(super) use devices::link::words as link_words;
pub use devices::link::{DeviceLinkApproval, DeviceLinkError, PeerDeviceLink};
pub use devices::sync::{
    DeviceApp, DeviceAppearance, DeviceIcon, DevicePlatform, LinkedHostedApp, PeerSyncOptions,
};
pub(super) use devices::BridgeDeviceSnapshot;
pub use devices::{DeviceChangeRefusal, PeerDeviceOptions};
pub use groups::{GroupCreateOptions, GroupError, GroupErrorCode, PeerGroupsSnapshot};
pub use notifications::{InboxUndo, PeerInbox, PeerNotifications};
pub use profile::{AvatarView, FriendHostedApp, PeerProfile, ProfilePatch, ProfileUpdateError};
pub use reachability::version::VersionNotice;
pub use relay::PreparedItem;
pub use settings::{
    KnockAudience, PeerSettings, RelayUse, RequestsAnswer, SettingLock, SettingLocks, SettingName,
    SettingsPatch,
};
pub use shares::{PeerShares, ShareCounts, ShareDraft, ShareFailure, ShareFilter};
pub use storage::{StorageKind, StorageKindUsage, StorageReport, StorageReportError};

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
    /// policy-filtered, coalesced notification delivery. the host owns presentation.
    pub notify: Option<NotificationSink>,
    /// host default until the person has saved or received their own policy.
    pub notify_policy: Option<NotificationPolicy>,
    /// called once when an item enters failed; the host may project a retry notification.
    pub on_outbox_failure: Option<OutboxFailureHook>,
    /// the app's limits over the defaults, built with `SocialLimits::resolve` so each value is
    /// kept within its policy floor and ceiling. the effective limits are in `snapshot.limits`.
    pub limits: SocialLimits,
    /// when outbox items are tried again, unless a kind sets its own; a relay hub retries held
    /// friend statements on it too. defaults to the outbox's standard schedule.
    pub retry: RetrySchedule,
    /// the seal and carrier chat sends through; without one, chat answers `unavailable`.
    pub chat: Option<PeerChatOptions>,
    pub app_extensions: Option<Arc<dyn AppExtensions>>,
    pub unlisted_apps: crate::social::UnlistedAppPolicy,
    /// an isolated knock store for this identity; absent disables knock handling.
    pub knock_store: Option<Arc<dyn crate::knock::KnockStore>>,
    /// authority-local resource admission; absent refuses resource-qualified knocks.
    pub resource_host: Option<Arc<dyn crate::acl::ResourceHost>>,
    /// authority for resources owned by this host; no remote admin fallback.
    pub admin_authority: Option<Arc<dyn crate::peer::admin::LocalAdminAuthority>>,
    /// the host's deletion of this device's data; without one, `erase_device` is refused.
    pub wipe: Option<Arc<dyn WipePort>>,
}

pub type ChangeHook = Arc<dyn Fn() + Send + Sync>;

#[derive(Clone)]
pub struct PeerRelayOptions {
    pub store: Arc<dyn RelayStore>,
    pub policy: RelayPolicy,
    pub hub: crate::relay::RelayHub,
    /// app ids this host relays for; `None` and an empty list both disable holding for others.
    /// each app's live role and holding policy come from `PeerOptions::resource_host`.
    pub hosted_apps: Option<Vec<String>>,
}

impl PeerRelayOptions {
    pub fn new(store: Arc<dyn RelayStore>) -> Self {
        Self {
            store,
            policy: RelayPolicy::default(),
            hub: crate::relay::RelayHub::default(),
            hosted_apps: None,
        }
    }

    pub(super) fn hosted_apps(&self) -> &[String] {
        self.hosted_apps.as_deref().unwrap_or_default()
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
            notify: None,
            notify_policy: None,
            on_outbox_failure: None,
            limits: SocialLimits::default(),
            retry: RetrySchedule::default(),
            chat: None,
            app_extensions: None,
            unlisted_apps: crate::social::UnlistedAppPolicy::Prompt,
            knock_store: None,
            resource_host: None,
            admin_authority: None,
            wipe: None,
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
    Outbox(#[from] OutboxError),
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

#[derive(Debug, Clone, serde::Serialize)]
#[non_exhaustive]
pub struct PeerFinding {
    pub code: &'static str,
    pub detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub count: Option<usize>,
}

#[non_exhaustive]
pub struct PeerSnapshot {
    /// the current display name of this peer.
    pub name: String,
    pub connection: TransportStatus,
    pub social: SocialSnapshot,
    pub findings: Vec<PeerFinding>,
    pub audience: PresenceAudience,
    pub reachability: Reachability,
    pub settings: PeerSettings,
    pub consent: Vec<ConsentRequest>,
    pub knocks_in: Vec<crate::knock::KnockRecord>,
    pub knocks_out: Vec<crate::knock::KnockRecord>,
    pub joined_apps: Vec<JoinedApp>,
    /// restored friends and joined apps still waiting for their own confirmation; they
    /// are not friends or joined apps and grant nothing.
    #[cfg(feature = "backup")]
    pub waiting: WaitingPeople,
    pub online: HashSet<PeerKey>,
    pub avatars: HashMap<PeerKey, AvatarView>,
    /// the pictures of owned and joined groups by hash.
    pub group_avatars: HashMap<String, AvatarView>,
    pub profile: PeerProfile,
    pub friend_profile_ext: HashMap<PeerKey, std::collections::BTreeMap<String, u64>>,
    /// friend-visible hosted apps by authenticated request authority.
    pub friend_hosted_apps: HashMap<PeerKey, Vec<FriendHostedApp>>,
    /// each friend's status while it has not passed its `clearAt`.
    pub friend_status: HashMap<PeerKey, crate::social::ProfileStatus>,
    /// the friends who said they know the requester, by pending request id.
    pub mutual_friends: HashMap<String, Vec<PeerKey>>,
    pub version_notices: HashMap<PeerKey, VersionNotice>,
    pub groups: PeerGroupsSnapshot,
    /// chat threads with unread counts, the most recent activity first.
    pub chat: PeerChatSnapshot,
    /// local registry entries used to display the unverified apps on incoming requests.
    pub registered_apps: Vec<AppEntry>,
    pub limits: PeerLimits,
    pub outbox: OutboxCounts,
    pub inbox: InboxCounts,
    pub shares: ShareCounts,
    pub device_key: PeerKey,
    /// a signed retirement of the local identity stopped networking without deleting data.
    pub retired: bool,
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
}

pub(super) struct Context {
    options: PeerOptions,
    runtime: Handle,
    // settle each command before an eager reply can read its still-unapplied outbound record.
    state: AsyncMutex<State>,
    group_lock: AsyncMutex<()>,
    findings: Mutex<Vec<PeerFinding>>,
    requests_suppressed: AtomicUsize,
    network_started: AtomicBool,
    network_stopped: CancellationToken,
    network_subscriptions: Mutex<Vec<Cancel>>,
    local_wipe: AsyncMutex<bool>,
    announcing_retirement: AtomicBool,
    inbound_budget: Mutex<reachability::Budget>,
    tasks: Mutex<JoinSet<()>>,
    outbox: outbox::Outbox,
    inbox_events: notifications::Events,
    relay_pushes: Mutex<HashSet<PeerKey>>,
    /// the hub's delivery retry: whether a pass is running, and when the last one began.
    hub_retry: Mutex<(bool, Option<i64>)>,
    /// relays that refused a kind for good this run: (relay, kind).
    relay_refused: Mutex<HashSet<(PeerKey, String)>>,
    relay_watch: Mutex<Option<Cancel>>,
    avatar_exchanges: Mutex<HashMap<PeerKey, bool>>,
    profile_fetches: Mutex<HashSet<PeerKey>>,
    mutuals: profile::MutualsState,
    weak: Weak<Self>,
    versions: reachability::version::Versions,
    directory: devices::Directory,
    #[cfg(feature = "backup")]
    backup_gate: AsyncMutex<()>,
    sync: devices::sync::SyncState,
    link: Mutex<Option<PeerDeviceLink>>,
    chat: chat::ChatState,
    consent: access::ConsentState,
    app_data: access::AppDataState,
    app_access_recheck: AsyncMutex<()>,
    knock_lock: AsyncMutex<()>,
    knock_checking: Mutex<HashSet<uuid::Uuid>>,
    /// failed app invite answers per caller identity, so a stranger cannot grind codes.
    invite_failures: Mutex<reachability::Budget>,
    dial_meter: Mutex<DialMeter>,
}

/// exchanges per friend in the current clock minute.
#[derive(Default)]
struct DialMeter {
    minute: i64,
    counts: HashMap<PeerKey, u32>,
}

impl DialMeter {
    fn count(&mut self, identity: &PeerKey, now: i64) -> u32 {
        let minute = now.div_euclid(60_000);
        if self.minute != minute {
            self.minute = minute;
            self.counts.clear();
        }
        let exchanges = self.counts.entry(identity.clone()).or_default();
        *exchanges += 1;
        *exchanges
    }
}

#[derive(Default)]
struct State {
    known: HashSet<PeerKey>,
    audience: PresenceAudience,
    reachability: Reachability,
    requests: Option<settings::RequestsAnswer>,
    knocks: KnockAudience,
    hydrated: bool,
    timers: timers::Timers,
    presence: presence::Presence,
    rejected_avatars: HashSet<(PeerKey, String)>,
    verified_avatars: HashMap<PeerKey, String>,
    received_profile_revisions: HashMap<PeerKey, String>,
}

impl PeerCore {
    pub async fn administered_resources(
        &self,
    ) -> Result<Vec<crate::peer::admin::AdminResource>, crate::peer::admin::AdminError> {
        use crate::peer::admin::AdminError;
        let Some(authority) = &self.inner.options.admin_authority else {
            return Ok(Vec::new());
        };
        let mut resources = Vec::new();
        for resource in authority.resources() {
            match self.admin(resource.clone()).await {
                Ok(_) if !resources.contains(resource) => resources.push(resource.clone()),
                Ok(_) | Err(AdminError::NotAdmin) => {}
                Err(error) => return Err(error),
            }
        }
        Ok(resources)
    }

    pub async fn admin(
        &self,
        resource: crate::peer::admin::AdminResource,
    ) -> Result<crate::peer::admin::PeerAdmin<'_>, crate::peer::admin::AdminError> {
        self.inner
            .admin_for(self.inner.options.signer.key(), resource)
            .await
    }

    pub fn open(options: PeerOptions) -> Result<Self, PeerError> {
        if options.signer.key() != options.transport.self_key() {
            return Err(PeerError::Invalid("signer and transport keys do not match"));
        }
        if options
            .relay
            .as_ref()
            .and_then(|relay| relay.hosted_apps.as_ref())
            .is_some_and(|apps| !crate::protocol::RelayApps::Only(apps.clone()).within_bounds())
        {
            return Err(PeerError::Invalid("invalid hosted relay apps"));
        }
        if !options.retry.valid() {
            return Err(PeerError::Invalid("invalid retry schedule"));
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
            inbox_events: notifications::Events::default(),
            findings: Mutex::default(),
            requests_suppressed: AtomicUsize::default(),
            network_started: AtomicBool::default(),
            network_stopped: CancellationToken::new(),
            network_subscriptions: Mutex::default(),
            local_wipe: AsyncMutex::default(),
            announcing_retirement: AtomicBool::default(),
            inbound_budget: Mutex::default(),
            tasks: Mutex::default(),
            outbox: outbox::Outbox::with_kinds([
                (
                    outbound::FRIEND_OUTBOX,
                    Arc::new(outbound::FriendOutbox) as Arc<dyn outbox::OutboxHandler>,
                ),
                (outbound::REMOVE_OUTBOX, Arc::new(outbound::RemoveOutbox)),
                (groups::GROUP_OUTBOX, Arc::new(groups::GroupOutbox)),
                (groups::NOTICE_OUTBOX, Arc::new(groups::NoticeOutbox)),
                (groups::REPLY_OUTBOX, Arc::new(groups::ReplyOutbox)),
                (relay::RELAY_OUTBOX, Arc::new(relay::RelayOutbox)),
                (chat::CHAT_OUTBOX, Arc::new(chat::ChatOutbox)),
                (shares::APP_ADDED, Arc::new(shares::AddedOutbox)),
                (
                    devices::removal::REMOVAL_OUTBOX,
                    Arc::new(devices::removal::RemovalOutbox),
                ),
            ]),
            relay_pushes: Mutex::default(),
            hub_retry: Mutex::default(),
            relay_refused: Mutex::default(),
            relay_watch: Mutex::default(),
            avatar_exchanges: Mutex::default(),
            profile_fetches: Mutex::default(),
            mutuals: profile::MutualsState::default(),
            weak: weak.clone(),
            versions: reachability::version::Versions::default(),
            directory: devices::Directory::default(),
            #[cfg(feature = "backup")]
            backup_gate: AsyncMutex::default(),
            sync: devices::sync::SyncState::default(),
            link: Mutex::default(),
            chat: chat::ChatState::default(),
            consent: access::ConsentState::default(),
            app_data: access::AppDataState::default(),
            app_access_recheck: AsyncMutex::default(),
            knock_lock: AsyncMutex::default(),
            knock_checking: Mutex::default(),
            invite_failures: Mutex::default(),
            dial_meter: Mutex::default(),
        });
        let weak = Arc::downgrade(&inner);
        let reachable = inner
            .options
            .transport
            .on_reachable(Arc::new(move |target| {
                if let Some(ctx) = weak
                    .upgrade()
                    .filter(|ctx| !ctx.network_stopped.is_cancelled())
                {
                    if let Some(peer) = &target {
                        ctx.start_avatar_exchange(peer, profile::AvatarExchange::Reachable);
                    }
                    ctx.fire(timers::Timer::AppAccessReachable(target.clone()));
                    ctx.fire(timers::Timer::OutboxReachable(target, None));
                }
            }));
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
        let weak = Arc::downgrade(&inner);
        let status_subscription =
            inner
                .options
                .transport
                .subscribe_status(Arc::new(move |status| {
                    if let Some(ctx) = weak.upgrade() {
                        if status == super::TransportStatus::Online {
                            ctx.fire(timers::Timer::AppAccessReachable(None));
                        }
                        if let Some(changed) = &ctx.options.on_change {
                            changed();
                        }
                    }
                }));
        *inner.network_subscriptions.lock().unwrap() =
            vec![subscription, reachable, status_subscription];
        inner.start_presence();
        inner.start_relay_watch();
        inner.start_sync();
        inner.start_status();
        #[cfg(feature = "backup")]
        backup::start(&inner);
        inner.fire(timers::Timer::OutboxStart);
        let core = Self { inner };
        chat::watch(&core);
        Ok(core)
    }

    /// builds local state first, then starts the transport in a task that the snapshot never awaits.
    pub async fn snapshot(&self) -> Result<PeerSnapshot, PeerError> {
        self.inner.ensure_hydrated().await?;
        let mut findings = self.inner.findings.lock().unwrap().clone();
        if let Some(finding) = self.inner.inbound_budget.lock().unwrap().summary() {
            findings.push(finding);
        }
        let count = self.inner.requests_suppressed.load(Ordering::Relaxed);
        if count > 0 {
            let noun = if count == 1 { "request" } else { "requests" };
            findings.push(PeerFinding {
                code: "requests_suppressed",
                count: Some(count),
                detail: format!("{count} {noun} suppressed"),
            });
        }
        let retired = match self.inner.device_set(self.inner.key()).await {
            Ok(Some(set)) if set.retired => {
                self.inner.freeze_retired();
                true
            }
            Ok(Some(set))
                if !set
                    .devices
                    .iter()
                    .any(|entry| entry.status == crate::devices::DeviceStatus::Active) =>
            {
                findings.push(PeerFinding {
                    code: "device_conflict",
                    detail: "a device conflict suspended all active devices".to_owned(),
                    count: None,
                });
                false
            }
            Err(PeerError::Device(crate::devices::DeviceOpError::DeviceRulesTooNew { .. })) => {
                findings.push(PeerFinding {
                    code: "device_rules_too_new",
                    detail: "device history requires newer rules".to_owned(),
                    count: None,
                });
                false
            }
            Ok(_) => false,
            Err(error) => return Err(error),
        };
        let state = self.inner.state.lock().await;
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
        let relay_use = settings::load(self.inner.options.store.as_ref())
            .await?
            .relay_use;
        let settings = settings::snapshot(
            &state,
            &social,
            &self.inner.options.setting_locks,
            relay_use,
        );
        let limits = PeerLimits {
            effective: self.inner.options.limits,
            current: limits::count(&social, &groups),
        };
        let (inbox, shares) = self.inner.inbox_counts(&social).await?;
        let (knocks_in, knocks_out) = self.inner.knock_records().await?;
        let (friend_profile_ext, friend_hosted_apps) =
            self.inner.friend_profile_ext(&social).await?;
        let snapshot = PeerSnapshot {
            name: profile.card.name.clone(),
            connection: if retired {
                TransportStatus::Offline
            } else {
                self.inner.options.transport.status()
            },
            avatars: self
                .inner
                .avatar_views(&state, &social, &profile.card)
                .await?,
            group_avatars: self.inner.group_avatar_views().await?,
            friend_profile_ext,
            friend_hosted_apps,
            friend_status: self.inner.friend_statuses(&social).await?,
            mutual_friends: self.inner.mutual_friends(),
            version_notices: self.inner.versions.notices(),
            groups,
            chat: self.chat().snapshot().await?,
            registered_apps: self.inner.registered_apps().await,
            limits,
            outbox: self.inner.outbox_counts().await?,
            inbox,
            shares,
            device_key: self.inner.options.signer.key().clone(),
            retired,
            profile,
            social,
            findings,
            audience: state.audience,
            reachability: state.reachability,
            settings,
            consent: self.inner.consent.requests(),
            knocks_in,
            knocks_out,
            joined_apps: self.joined_apps().await?,
            #[cfg(feature = "backup")]
            waiting: self.inner.waiting_people().await?,
            online: state.presence.online(),
            #[cfg(feature = "test-utils")]
            presence_transitions: state.presence.transitions.clone(),
        };
        if !self
            .inner
            .network_started
            .swap(true, std::sync::atomic::Ordering::AcqRel)
        {
            let transport = self.inner.options.transport.clone();
            let context = Arc::downgrade(&self.inner);
            self.inner.runtime.spawn(async move {
                let Some(context) = context.upgrade() else {
                    return;
                };
                tokio::select! {
                    biased;
                    _ = context.network_stopped.cancelled() => {}
                    result = transport.start() => {
                        if let Err(_error) = result {
                            tracing::warn!(code = "peer.transport_start_failed", "peer transport startup failed");
                        }
                    }
                }
            });
        }
        Ok(snapshot)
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
        self.inner.stop_network();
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
        self.inner.stop_network();
        self.inner.tasks.lock().unwrap().abort_all();
    }
}

/// closes a dialled stream when dropped: an exchange cancelled mid-way (an outbox attempt
/// stopped because its item settled another way) must not leave the other side waiting.
pub(super) struct ClosingStream(pub(super) Box<dyn super::Stream>);

impl Drop for ClosingStream {
    fn drop(&mut self) {
        self.0.close();
    }
}

impl std::ops::Deref for ClosingStream {
    type Target = dyn super::Stream;

    fn deref(&self) -> &Self::Target {
        self.0.as_ref()
    }
}

impl Context {
    async fn dial(&self, key: &PeerKey) -> Result<Box<dyn super::Stream>, DialError> {
        self.dial_friend(key, key).await
    }

    async fn dial_friend(
        &self,
        key: &PeerKey,
        identity: &PeerKey,
    ) -> Result<Box<dyn super::Stream>, DialError> {
        if !self.network_stopped.is_cancelled() {
            let exchanges = self
                .dial_meter
                .lock()
                .unwrap()
                .count(identity, self.options.clock.now().get());
            let peer = hex::encode(&identity.public_key[..identity.public_key.len().min(4)]);
            tracing::info!(%peer, exchanges, "exchanges to this friend this minute");
        }
        tokio::select! {
            biased;
            _ = self.network_stopped.cancelled() => Err(DialError::new(
                super::DialErrorKind::Refused, Some("peer networking is stopped".into()),
            )),
            result = self.options.transport.dial_for_identity(key, identity) => result,
        }
    }

    fn stop_network(&self) -> bool {
        let mut subscriptions = self.network_subscriptions.lock().unwrap();
        if self.network_stopped.is_cancelled() {
            return false;
        }
        self.network_stopped.cancel();
        let subscriptions = std::mem::take(&mut *subscriptions);
        for subscription in subscriptions {
            subscription.cancel();
        }
        self.outbox.close();
        if let Some(link) = self.link.lock().unwrap().as_ref() {
            link.cancel();
        }
        true
    }

    fn freeze_retired(&self) {
        if self.announcing_retirement.load(Ordering::Acquire) || !self.stop_network() {
            return;
        }
        // the transport may wait for its inbound handlers to return.
        let transport = self.options.transport.clone();
        self.runtime.spawn(async move {
            if let Err(_error) = transport.shutdown().await {
                tracing::warn!(
                    code = "peer.transport_shutdown_failed",
                    "retired peer transport shutdown failed"
                );
            }
        });
    }

    async fn registered_apps(&self) -> Vec<AppEntry> {
        self.inbox().list_apps().await.unwrap_or_default()
    }

    pub(super) async fn ensure_hydrated(&self) -> Result<(), PeerError> {
        let mut state = self.state.lock().await;
        if state.hydrated {
            return Ok(());
        }
        match self.device_set(self.key()).await {
            Ok(Some(set)) if set.retired => self.freeze_retired(),
            Ok(_)
            | Err(PeerError::Device(crate::devices::DeviceOpError::DeviceRulesTooNew { .. })) => {}
            Err(error) => return Err(error),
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
        state.knocks = self
            .options
            .setting_locks
            .knocks
            .as_ref()
            .map_or(stored.knocks.unwrap_or_default(), |lock| lock.value);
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
        self.sweep_avatars(&mut state).await?;
        self.start_retention(&mut state).await;
        self.prime_inbox(&state).await;
        state.hydrated = true;
        Ok(())
    }

    async fn remember(&self, state: &mut State, peer: PeerKey) -> Result<(), PeerError> {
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

    pub(super) async fn admin_for(
        &self,
        device: &PeerKey,
        resource: crate::peer::admin::AdminResource,
    ) -> Result<crate::peer::admin::PeerAdmin<'_>, crate::peer::admin::AdminError> {
        use crate::peer::admin::{AdminError, PeerAdmin};
        PeerAdmin::open(
            self.options
                .admin_authority
                .clone()
                .ok_or(AdminError::NotAdmin)?,
            device.clone(),
            self.options.clock.clone(),
            resource,
            Some(PeerAccess(self)),
        )
        .await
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
        self.inbox_events.changed(self);
        if let Some(hook) = &self.options.on_change {
            hook();
        }
    }

    /// notifies when dropped, so a command reports on every return path after its state lock.
    fn changed_on_return(&self) -> ChangedOnReturn<'_> {
        ChangedOnReturn(self)
    }

    fn finding(&self, code: &'static str, detail: impl ToString) {
        tracing::warn!(
            code = "peer.finding",
            finding = code,
            "peer finding recorded"
        );
        self.findings.lock().unwrap().push(PeerFinding {
            code,
            detail: detail.to_string(),
            count: None,
        });
    }
}

struct ChangedOnReturn<'a>(&'a Context);

impl Drop for ChangedOnReturn<'_> {
    fn drop(&mut self) {
        self.0.changed();
    }
}
