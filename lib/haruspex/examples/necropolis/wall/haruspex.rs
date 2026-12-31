#[path = "actions.rs"]
pub(crate) mod actions;
#[path = "authority.rs"]
mod authority;
#[path = "board.rs"]
mod board;
#[path = "live.rs"]
pub(crate) mod live;

use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use haruspex::{
    acl::{
        AclEvaluator, ActionScope, ActionScopes, Caller, GrantStore, Resource, ResourceHost,
        ResourcePolicy, Role, RoleGrant, Subject,
    },
    api::knocks::{KnockEvents, KnockRequest},
    identity::{
        lookup::active_identity_for_device, DeviceNode, Identity, IdentityStore,
        IdentityUniqueMetadataStore, PeerKey,
    },
    inbox::{AppEntry, AppPatch, AppWrite, InboxStore, SocialInboxStore},
    peer::{
        admin::{AdminInviteOptions, AdminInvitePayload, AdminResource, AdminResourceKind},
        bootstrap::{open_bootstrap, BootstrapOptions, BootstrapState},
        AppData, AppError, AppRegistration, AppSend, Cancel, ChangeHook, PeerBridge, PeerCore,
        ScopedError, SystemClock,
    },
    record::{ExtRegistry, RecordLimits},
    social::{Scope, ScopedVerb, SocialOwner, SqliteSocialStore, Verb},
};
use serde_json::Value;
use tokio::{
    sync::{mpsc, Mutex, Notify},
    task::JoinHandle,
    time::Instant,
};
use uuid::Uuid;

use authority::{valid_name, Access, WallEngine, MAX_TITLE_CHARS};
pub use authority::{Error, Operation, Paint, View};
#[cfg(test)]
pub use board::Board;
pub use board::{BoardError, Image};

pub(crate) const APP: &str = "necropolis";
type HostError = Box<dyn std::error::Error + Send + Sync>;

pub fn resource() -> Resource {
    Resource {
        kind: "app".into(),
        id: APP.into(),
    }
}

pub fn actions() -> ActionScopes {
    // declare what the authority can grant, independently of personal consent.
    ActionScopes::new(vec![
        action("wall:view", Verb::Read, Role::Viewer, Role::Viewer, false),
        action("wall:paint", Verb::Write, Role::Member, Role::Member, true),
        action("wall:reset", Verb::Write, Role::Admin, Role::Admin, false),
        action("wall:rename", Verb::Write, Role::Admin, Role::Admin, false),
        action("wall:share", Verb::Write, Role::Member, Role::Admin, true),
    ])
    .expect("wall action declarations are valid")
}

fn action(name: &str, verb: Verb, min: Role, default: Role, group_assignable: bool) -> ActionScope {
    ActionScope::new(
        ScopedVerb::new(Scope::action(name), verb),
        min,
        Some(default),
        group_assignable,
    )
}

pub async fn register(peer: &PeerCore) -> Result<(), AppError> {
    // register display metadata without granting either app or personal access.
    peer.apps().register(AppRegistration::new(APP, APP)).await
}

pub fn admin_resource() -> AdminResource {
    AdminResource {
        kind: AdminResourceKind::App,
        id: APP.into(),
    }
}

pub(crate) struct WallKnockEvents;

impl KnockEvents for WallKnockEvents {
    fn created(&self, _: &KnockRequest) {}
    fn accepted(&self, _: &KnockRequest) {}
}

pub struct WallHost {
    pub authority: Arc<WallAuthority>,
    pub(crate) identities: haruspex::identity::sqlite::SqliteIdentityStore,
    pub(crate) grants: Arc<haruspex::acl::sqlite::SqliteGrantStore>,
    pub(crate) commit_lock: Arc<Mutex<()>>,
}

impl WallHost {
    pub async fn prepare(options: &mut BootstrapOptions, dir: &Path) -> Result<Self, HostError> {
        // keep the wall title apart from every peer's app registration.
        let pool = haruspex::sqlite::open(dir).await?;
        let names = SocialInboxStore::new(
            Arc::new(SqliteSocialStore::with_owner(
                pool.clone(),
                SocialOwner::app(APP, "wall")?,
            )?),
            RecordLimits::DEFAULT,
            ExtRegistry::standard(),
            RecordLimits::DEFAULT,
        );
        let name = names
            .get_app(APP)
            .await
            .map_err(|error| format!("could not load wall title: {error:?}"))?
            .map(|entry| entry.name);
        if name
            .as_deref()
            .is_some_and(|name| name != name.trim() || !valid_name(name, MAX_TITLE_CHARS))
        {
            return Err("invalid stored wall title".into());
        }
        let identities = haruspex::identity::sqlite::SqliteIdentityStore::new(pool.clone());
        let grants = Arc::new(haruspex::acl::sqlite::SqliteGrantStore::new(pool.clone()));
        let groups = Arc::new(haruspex::group::sqlite::SqliteGroupStore::new(pool.clone()));
        let clock = options
            .clock
            .get_or_insert_with(|| Arc::new(SystemClock::new()));
        let admin = Arc::new(haruspex::sqlite::admin::SqliteAdminAuthority::new(
            pool,
            vec![admin_resource()],
            clock.clone(),
            Arc::new(WallKnockEvents),
            None,
            Vec::new(),
        ));
        let admission = admin.admission();
        match admission.policy(&resource()).await {
            Ok(_) => {}
            Err(haruspex::error::StoreError::NotFound) => {
                admission
                    .set_policy(&resource(), &ResourcePolicy::default())
                    .await?;
            }
            Err(error) => return Err(error.into()),
        }
        let commit_lock = admin.commit_lock();
        let evaluator = AclEvaluator::new(grants.clone(), groups);
        let authority = Arc::new(WallAuthority {
            names: Some(names),
            ..WallAuthority::create(
                evaluator,
                commit_lock.clone(),
                name,
                WallAuthority::random_seed,
            )
            .map_err(|error| format!("invalid wall board: {error:?}"))?
        });
        options.admin_authority = Some(admin);
        Ok(Self {
            authority,
            identities,
            grants,
            commit_lock,
        })
    }

    pub async fn seed(
        &self,
        key: &PeerKey,
        device: Option<&PeerKey>,
        role: Role,
    ) -> Result<(), HostError> {
        let _commit = self.commit_lock.lock().await;
        let now = i64::try_from(SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs())?;
        let identity = self.bind_identity(key, device, now).await?;
        let subject = Subject::Identity {
            identity_id: identity.id,
        };
        if role == Role::Root
            && self
                .grants
                .grants_on(resource())
                .await?
                .iter()
                .any(|grant| grant.role == Role::Root && grant.subject != subject)
        {
            return Err("the wall already has a different root identity".into());
        }
        self.grants
            .grant(RoleGrant {
                subject,
                resource: resource(),
                role,
                granted_by: "necropolis".into(),
                granted_at: now,
                expires_at: None,
                removed_at: None,
            })
            .await?;
        Ok(())
    }

    async fn bind_identity(
        &self,
        key: &PeerKey,
        device: Option<&PeerKey>,
        now: i64,
    ) -> Result<Identity, HostError> {
        let key = key.canonical_text()?;
        // use unique identity metadata rather than deriving an ACL id from a key.
        let identity = match self
            .identities
            .find_by_metadata_text("peer_key", &key)
            .await?
        {
            Some(identity) if identity.deleted_at.is_none() => identity,
            Some(_) => return Err("wall identity is deleted".into()),
            None => {
                let identity = Identity {
                    id: Uuid::new_v4(),
                    username: None,
                    created_at: now,
                    metadata: Some(serde_json::json!({"peer_key": key})),
                    deleted_at: None,
                };
                if !self
                    .identities
                    .compare_and_set_with_unique_metadata(None, identity.clone(), "peer_key")
                    .await?
                {
                    return Err("could not seed wall identity".into());
                }
                identity
            }
        };
        let device = device.map(PeerKey::canonical_text).transpose()?;
        for node_id in
            std::iter::once(key.as_str()).chain(device.as_deref().filter(|device| *device != key))
        {
            self.identities
                .add_device(DeviceNode {
                    identity_id: identity.id,
                    node_id: node_id.to_owned(),
                    instance_name: None,
                    created_at: now,
                    last_seen_at: now,
                    deleted_at: None,
                })
                .await?;
        }
        Ok(identity)
    }

    pub async fn seed_cast_member(
        &self,
        peer: &PeerCore,
        owners: &HashSet<PeerKey>,
        role: Role,
    ) -> Result<PeerKey, Box<dyn std::error::Error + Send + Sync>> {
        // bind the peer's authenticated device to its seeded wall identity.
        let snapshot = peer.snapshot().await?;
        let key = snapshot.social.local_peer;
        let role = if owners.contains(&key) {
            Role::Admin
        } else {
            role
        };
        self.seed(&key, Some(&snapshot.device_key), role).await?;
        Ok(key)
    }

    pub async fn acl_identity(
        &self,
        from: &PeerKey,
    ) -> Result<Option<Uuid>, haruspex::error::StoreError> {
        let key = from
            .canonical_text()
            .map_err(|error| haruspex::error::StoreError::Conflict(error.to_string()))?;
        // resolve an authenticated identity key or a known active device; refuse unknown senders.
        if let Some(identity) = self
            .identities
            .find_by_metadata_text("peer_key", &key)
            .await?
        {
            return Ok(identity.deleted_at.is_none().then_some(identity.id));
        }
        Ok(active_identity_for_device(&self.identities, &key)
            .await?
            .map(|identity| identity.id))
    }
}

pub struct WallAuthority {
    pub(crate) evaluator: AclEvaluator,
    pub(crate) actions: ActionScopes,
    commit_lock: Arc<Mutex<()>>,
    engine: WallEngine,
    names: Option<SocialInboxStore>,
}

impl WallAuthority {
    /// all writers of the resource's grants and access groups must hold `commit_lock`.
    pub fn new(evaluator: AclEvaluator, commit_lock: Arc<Mutex<()>>) -> Result<Self, BoardError> {
        Self::create(evaluator, commit_lock, None, Self::random_seed)
    }

    pub fn with_owner(
        evaluator: AclEvaluator,
        commit_lock: Arc<Mutex<()>>,
        username: &str,
    ) -> Result<Self, BoardError> {
        Self::create(
            evaluator,
            commit_lock,
            Some(format!("{username}'s wall")),
            Self::random_seed,
        )
    }

    pub(crate) fn create<F>(
        evaluator: AclEvaluator,
        commit_lock: Arc<Mutex<()>>,
        name: Option<String>,
        seed_source: F,
    ) -> Result<Self, BoardError>
    where
        F: Fn() -> u32 + Send + Sync + 'static,
    {
        Ok(Self {
            evaluator,
            actions: actions(),
            commit_lock,
            engine: WallEngine::new(name, seed_source)?,
            names: None,
        })
    }

    /// `caller` must come from the authenticated device-to-identity binding, not request data.
    pub async fn apply(&self, op: Operation, caller: &Caller) -> Result<View, Error> {
        let _commit = self.commit_lock.lock().await;
        self.apply_locked(op, caller).await
    }

    fn random_seed() -> u32 {
        Uuid::new_v4().as_u128() as u32
    }

    async fn apply_locked(&self, op: Operation, caller: &Caller) -> Result<View, Error> {
        let identity = caller.identity_id.ok_or(Error::Denied)?;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| Error::Clock)?
            .as_secs();
        let now = i64::try_from(now).map_err(|_| Error::Clock)?;
        // re-read current role and access-group scopes immediately before the operation.
        let access = self
            .evaluator
            .effective_access(identity, &resource(), &[], now, None, &self.actions)
            .await
            .map_err(|error| Error::Access(error.to_string()))?
            .ok_or(Error::Denied)?;
        let allows = |name, verb| access.allows(&Scope::action(name), verb);
        let access = Access {
            can_view: allows("wall:view", Verb::Read),
            can_paint: allows("wall:paint", Verb::Write),
            can_reset: allows("wall:reset", Verb::Write) && access.role.is_admin(),
            can_rename: allows("wall:rename", Verb::Write) && access.role.is_admin(),
            can_share: allows("wall:share", Verb::Write),
        };
        self.engine
            .apply(op, access, async |name, initialized| {
                let Some(names) = &self.names else {
                    return Ok(());
                };
                let write = if initialized {
                    let mut patch = AppPatch::default();
                    patch.name = Some(name.to_owned());
                    AppWrite::Update {
                        id: APP.into(),
                        patch,
                    }
                } else {
                    AppWrite::Register {
                        entry: AppEntry::new(APP, name, 1),
                        if_absent: true,
                    }
                };
                if !names
                    .write_app(write)
                    .await
                    .map_err(|error| Error::Storage(format!("{error:?}")))?
                {
                    return Err(Error::Storage("wall title was not saved".into()));
                }
                Ok(())
            })
            .await
    }
}

pub struct WallLive {
    subscription: Cancel,
    task: JoinHandle<()>,
    dirty: Arc<Notify>,
}

impl Drop for WallLive {
    fn drop(&mut self) {
        // release the app-data subscription when the host stops.
        self.subscription.cancel();
        // stop the live sender task when the host stops.
        self.task.abort();
    }
}

impl WallHost {
    pub async fn mint_viewer_invite(
        &self,
        peer: &PeerCore,
        recipient: &PeerKey,
    ) -> Result<AdminInvitePayload, HostError> {
        let admin = peer.admin(admin_resource()).await?;
        {
            let _commit = self.commit_lock.lock().await;
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)?
                .as_secs()
                .try_into()?;
            // this pins the recipient for the invite, not a grant or transport proof.
            self.bind_identity(recipient, None, now).await?;
        }
        let codes = admin
            .generate_invites(
                AdminInviteOptions {
                    role: Role::Viewer,
                    count: Some(1),
                    word_count: None,
                    expires_hours: Some(1),
                    uses: Some(1),
                    recipient: Some(recipient.canonical_text()?),
                },
                None,
            )
            .await?;
        Ok(admin
            .invite_payload(codes.first().ok_or("wall invite was not created")?)
            .await?)
    }

    pub fn start_live(self: Arc<Self>, peer: Arc<PeerCore>) -> Result<WallLive, ScopedError> {
        self.start_live_notifying(peer, None)
    }

    fn start_live_notifying(
        self: Arc<Self>,
        peer: Arc<PeerCore>,
        changed: Option<ChangeHook>,
    ) -> Result<WallLive, ScopedError> {
        let (tx, mut rx) = mpsc::channel::<AppData>(128);
        // subscribe to transport-authenticated wall messages on the app peer.
        let subscription = peer.for_app(APP).subscribe(Arc::new(move |data| {
            if tx.try_send(data.clone()).is_err() {
                tracing::warn!("wall inbound queue is full or closed");
            }
        }))?;
        let dirty = Arc::new(Notify::new());
        let updates = dirty.clone();
        let task = tokio::spawn(async move {
            let mut viewers = HashMap::<PeerKey, live::Viewer>::new();
            let mut timer = tokio::time::interval(Duration::from_millis(250));
            loop {
                tokio::select! {
                    Some(data) = rx.recv() => self.receive(data, &mut viewers, changed.as_ref()).await,
                    _ = updates.notified() => viewers.values_mut().for_each(|viewer| viewer.dirty = true),
                    _ = timer.tick() => self.flush(&peer, &mut viewers).await,
                    else => break,
                }
            }
        });
        Ok(WallLive {
            subscription,
            task,
            dirty,
        })
    }

    async fn mount(
        self: Arc<Self>,
        bridge: &PeerBridge,
        peer: Arc<PeerCore>,
        changed: Option<ChangeHook>,
    ) -> Result<(), HostError> {
        let snapshot = peer.snapshot().await?;
        if snapshot.retired {
            return Ok(());
        }
        let root = snapshot.social.local_peer;
        self.seed(&root, Some(&snapshot.device_key), Role::Root)
            .await?;
        register(&peer).await?;
        let service = Arc::new(
            self.clone()
                .start_live_notifying(peer.clone(), changed.clone())?,
        );
        let on_change = changed.clone();
        bridge.attach_local_app(APP, &peer, move |body| {
            let (host, root, service, changed) = (
                self.clone(),
                root.clone(),
                service.clone(),
                on_change.clone(),
            );
            async move {
                let (view, mutated) = host.local_call(&root, &body).await?;
                if mutated {
                    service.dirty.notify_one();
                    if let Some(changed) = changed {
                        changed();
                    }
                }
                live::message(&view, None, None).map_err(|_| "wall snapshot failed".to_owned())
            }
        });
        if let Some(changed) = changed {
            changed();
        }
        Ok(())
    }

    async fn local_call(&self, root: &PeerKey, body: &Value) -> Result<(View, bool), &'static str> {
        let _commit = self.commit_lock.lock().await;
        let caller = self.caller(root).await.ok_or("wall access denied")?;
        let current = self
            .authority
            .apply_locked(Operation::View, &caller)
            .await
            .map_err(live::notice)?;
        let operation = live::request_operation(body, current.can_reset)?;
        let view = self
            .authority
            .apply_locked(operation, &caller)
            .await
            .map_err(live::notice)?;
        let changed = view.revision != current.revision;
        Ok((view, changed))
    }

    async fn caller(&self, from: &PeerKey) -> Option<Caller> {
        match self.acl_identity(from).await {
            Ok(Some(identity)) => {
                Some(Caller::new("wall-client", Role::Root).with_identity(identity))
            }
            Ok(None) => None,
            Err(error) => {
                tracing::error!(%error, "wall identity lookup failed");
                None
            }
        }
    }

    async fn receive(
        &self,
        data: AppData,
        viewers: &mut HashMap<PeerKey, live::Viewer>,
        on_change: Option<&ChangeHook>,
    ) {
        let id = data.body["id"].as_str();
        let Some(caller) = self.caller(&data.from).await else {
            return;
        };
        let current = match self.authority.apply(Operation::View, &caller).await {
            Ok(view) => view,
            Err(Error::Denied) => {
                viewers.remove(&data.from);
                return;
            }
            Err(error) => {
                tracing::error!(?error, "wall access check failed");
                return;
            }
        };
        if !viewers.contains_key(&data.from) && viewers.len() >= 64 {
            tracing::warn!("wall viewer limit reached");
            return;
        }
        let is_view = data.body["op"] == "view";
        let operation = match live::request_operation(&data.body, current.can_reset) {
            Ok(operation) => operation,
            Err(notice) => {
                let viewer = viewers.entry(data.from).or_insert_with(live::Viewer::new);
                viewer.sent = None;
                viewer.notice = Some(notice);
                viewer.dirty = true;
                viewer.result(id, Some(notice));
                return;
            }
        };
        let result = self.authority.apply(operation, &caller).await;
        let changed = matches!(&result, Ok(view) if view.revision != current.revision);
        if changed {
            for viewer in viewers.values_mut() {
                viewer.dirty = true;
            }
            if let Some(changed) = on_change {
                changed();
            }
        }
        let viewer = viewers.entry(data.from).or_insert_with(live::Viewer::new);
        if is_view {
            viewer.sent = None;
        }
        viewer.dirty = true;
        let notice = if let Err(error) = result {
            viewer.sent = None;
            Some(live::notice(error))
        } else {
            None
        };
        if notice.is_some() {
            viewer.notice = notice;
        }
        viewer.result(id, notice);
    }

    async fn flush(&self, peer: &PeerCore, viewers: &mut HashMap<PeerKey, live::Viewer>) {
        let mut removed = Vec::new();
        for (key, viewer) in viewers.iter_mut() {
            if !viewer.dirty || Instant::now() < viewer.next {
                continue;
            }
            let _commit = self.commit_lock.lock().await;
            let Some(caller) = self.caller(key).await else {
                removed.push(key.clone());
                continue;
            };
            let view = match self.authority.apply_locked(Operation::View, &caller).await {
                Ok(view) => view,
                Err(Error::Denied) => {
                    removed.push(key.clone());
                    continue;
                }
                Err(error) => {
                    tracing::error!(?error, "wall access check failed");
                    viewer.next = Instant::now() + Duration::from_secs(8);
                    continue;
                }
            };
            let mut message = match live::message(&view, viewer.sent.as_ref(), viewer.notice) {
                Ok(message) => message,
                Err(error) => {
                    tracing::error!(?error, "wall snapshot failed");
                    viewer.next = Instant::now() + Duration::from_secs(8);
                    continue;
                }
            };
            message["results"] = serde_json::json!(viewer.results);
            // send only after checking the recipient's current wall access.
            let sent =
                tokio::time::timeout(Duration::from_secs(2), peer.for_app(APP).send(key, message))
                    .await;
            viewer.next = Instant::now() + Duration::from_secs(8);
            if matches!(sent, Ok(AppSend::Delivered)) {
                viewer.sent = Some(view);
                viewer.notice = None;
                viewer.results.clear();
                viewer.dirty = false;
            } else {
                tracing::warn!(?sent, "wall update was not delivered");
            }
        }
        for key in removed {
            viewers.remove(&key);
        }
    }
}

pub async fn open_own_bridge(
    mut options: BootstrapOptions,
    authority_dir: &Path,
) -> Result<Arc<PeerBridge>, HostError> {
    let changed = options.on_change.clone();
    let host = Arc::new(WallHost::prepare(&mut options, authority_dir).await?);
    let bootstrap = open_bootstrap(options).await?;
    let mut states = bootstrap.subscribe();
    let bridge = Arc::new(PeerBridge::from_bootstrap(bootstrap));
    let current = states.borrow_and_update().clone();
    if let BootstrapState::Ready { peer } = current {
        host.mount(&bridge, peer, changed).await?;
    } else {
        let bridge = Arc::downgrade(&bridge);
        tokio::spawn(async move {
            while states.changed().await.is_ok() {
                let state = states.borrow_and_update().clone();
                if let BootstrapState::Ready { peer } = state {
                    if let Some(bridge) = bridge.upgrade() {
                        if let Err(error) = host.mount(&bridge, peer, changed).await {
                            tracing::error!(%error, "could not host own wall");
                        }
                    }
                    break;
                }
            }
        });
    }
    Ok(bridge)
}

pub async fn connect_cast_member(member: &PeerCore, authority: &PeerCore) -> Result<(), String> {
    use haruspex::{friend::FriendStatus, social::FriendRequestStatus};

    // read the member's current identity and friendship state.
    let member_snapshot = member.snapshot().await.map_err(|error| error.to_string())?;
    // read the wall peer's identity and friendship state.
    let wall_key = authority
        .snapshot()
        .await
        .map_err(|error| error.to_string())?
        .social
        .local_peer;
    let member_key = member_snapshot.social.local_peer.clone();
    let friend = |snapshot: &haruspex::peer::PeerSnapshot, key: &PeerKey| {
        snapshot.social.edges.iter().any(|edge| {
            edge.peer_key.as_ref() == Some(key)
                && matches!(edge.status, FriendStatus::Accepted | FriendStatus::Allowed)
        })
    };
    let pending = member_snapshot
        .social
        .outbound_requests
        .iter()
        .any(|request| {
            request.to.key == wall_key && request.status == FriendRequestStatus::Pending
        });
    if !friend(&member_snapshot, &wall_key) && !pending {
        // the host-controlled member requests friendship with the separate app peer.
        member
            .add_friend(wall_key.clone(), None)
            .await
            .map_err(|error| error.to_string())?;
    }
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            // recheck whether the reciprocal friendship is established.
            let wall = authority
                .snapshot()
                .await
                .map_err(|error| error.to_string())?;
            // recheck the member's reciprocal friendship state.
            let member = member.snapshot().await.map_err(|error| error.to_string())?;
            if friend(&wall, &member_key) && friend(&member, &wall_key) {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    })
    .await
    .map_err(|_| "cast friendship with wall timed out".to_owned())?
}

pub async fn accept_seeded_friends(
    authority: &PeerCore,
    allowed: &Mutex<HashSet<PeerKey>>,
) -> Result<(), haruspex::peer::PeerError> {
    use haruspex::social::FriendRequestStatus;

    loop {
        // read pending peer consent requests.
        let snapshot = authority.snapshot().await?;
        for request in &snapshot.social.pending_requests {
            let is_allowed = allowed.lock().await.contains(&request.from.key);
            if request.status == FriendRequestStatus::Pending && is_allowed {
                // the app peer accepts only host-seeded cast and owner identities.
                authority
                    .accept_request(&request.from.key, &request.request_id)
                    .await?;
            }
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}
