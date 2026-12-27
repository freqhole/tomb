#[path = "actions.rs"]
mod actions;
#[path = "authority.rs"]
mod authority;
#[path = "board.rs"]
mod board;
#[path = "live.rs"]
mod live;

use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use haruspex::{
    acl::{
        AclEvaluator, ActionScope, ActionScopes, Caller, GrantStore, Resource, Role, RoleGrant,
        Subject,
    },
    identity::{
        lookup::active_identity_for_device, DeviceNode, Identity, IdentityStore,
        IdentityUniqueMetadataStore, PeerKey,
    },
    peer::{AppData, AppError, AppRegistration, AppSend, Cancel, PeerCore, ScopedError},
    social::{Scope, ScopedVerb, Verb},
};
use tokio::{
    sync::{mpsc, Mutex},
    task::JoinHandle,
    time::Instant,
};
use uuid::Uuid;

use authority::{Access, WallEngine};
pub use authority::{Error, Operation, Paint, View};
#[cfg(test)]
pub use board::Board;
pub use board::{BoardError, Image};

const APP: &str = "wall";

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
    peer.apps()
        .register(AppRegistration::new(APP, "necropolis wall"))
        .await
}

pub async fn open(peer: &PeerCore) -> Result<WallAuthority, String> {
    register(peer).await.map_err(|error| error.to_string())?;
    // use the example's in-memory stores until the host supplies its app authority.
    let pool = haruspex::testing::open_in_memory().await;
    let evaluator = AclEvaluator::new(
        Arc::new(haruspex::testing::grant_store(&pool)),
        Arc::new(haruspex::testing::group_store(&pool)),
    );
    WallAuthority::new(evaluator, Arc::new(Mutex::new(())))
        .map_err(|error| format!("invalid wall board: {error:?}"))
}

pub struct WallHost {
    pub authority: Arc<WallAuthority>,
    identities: haruspex::identity::sqlite::SqliteIdentityStore,
    grants: Arc<haruspex::acl::sqlite::SqliteGrantStore>,
    commit_lock: Arc<Mutex<()>>,
}

impl WallHost {
    pub async fn open(
        peer: &PeerCore,
        dir: &Path,
    ) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        register(peer).await?;
        // keep the example's grants and identity bindings in the app's own store.
        let pool = haruspex::sqlite::open(dir).await?;
        let identities = haruspex::identity::sqlite::SqliteIdentityStore::new(pool.clone());
        let grants = Arc::new(haruspex::acl::sqlite::SqliteGrantStore::new(pool.clone()));
        let groups = Arc::new(haruspex::group::sqlite::SqliteGroupStore::new(pool));
        let commit_lock = Arc::new(Mutex::new(()));
        let evaluator = AclEvaluator::new(grants.clone(), groups);
        let authority = Arc::new(
            WallAuthority::new(evaluator, commit_lock.clone())
                .map_err(|error| format!("invalid wall board: {error:?}"))?,
        );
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
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let _commit = self.commit_lock.lock().await;
        let key = key.canonical_text()?;
        let now = i64::try_from(SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs())?;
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
        if let Some(device) = device {
            // register only a host-known device as belonging to this identity.
            self.identities
                .add_device(DeviceNode {
                    identity_id: identity.id,
                    node_id: device.canonical_text()?,
                    instance_name: None,
                    created_at: now,
                    last_seen_at: now,
                    deleted_at: None,
                })
                .await?;
        }
        // seed the app resource role; the ACL evaluator remains the authority for operations.
        self.grants
            .grant(RoleGrant {
                subject: Subject::Identity {
                    identity_id: identity.id,
                },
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
    evaluator: AclEvaluator,
    actions: ActionScopes,
    commit_lock: Arc<Mutex<()>>,
    engine: WallEngine,
}

impl WallAuthority {
    /// all writers of the resource's grants and access groups must hold `commit_lock`.
    pub fn new(evaluator: AclEvaluator, commit_lock: Arc<Mutex<()>>) -> Result<Self, BoardError> {
        Self::create(evaluator, commit_lock, "owner", false, Self::random_seed)
    }

    pub fn with_owner(
        evaluator: AclEvaluator,
        commit_lock: Arc<Mutex<()>>,
        username: &str,
    ) -> Result<Self, BoardError> {
        Self::create(evaluator, commit_lock, username, true, Self::random_seed)
    }

    fn create<F>(
        evaluator: AclEvaluator,
        commit_lock: Arc<Mutex<()>>,
        username: &str,
        name_initialized: bool,
        seed_source: F,
    ) -> Result<Self, BoardError>
    where
        F: Fn() -> u32 + Send + Sync + 'static,
    {
        Ok(Self {
            evaluator,
            actions: actions(),
            commit_lock,
            engine: WallEngine::new(username, name_initialized, seed_source)?,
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
        self.engine.apply(op, access).await
    }
}

pub struct WallLive {
    subscription: Cancel,
    task: JoinHandle<()>,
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
    pub fn start_live(self: Arc<Self>, peer: Arc<PeerCore>) -> Result<WallLive, ScopedError> {
        let (tx, mut rx) = mpsc::channel::<AppData>(128);
        // subscribe to transport-authenticated wall messages on the app peer.
        let subscription = peer.for_app(APP).subscribe(Arc::new(move |data| {
            if tx.try_send(data.clone()).is_err() {
                tracing::warn!("wall inbound queue is full or closed");
            }
        }))?;
        let task = tokio::spawn(async move {
            let mut viewers = HashMap::<PeerKey, live::Viewer>::new();
            let mut timer = tokio::time::interval(Duration::from_millis(250));
            loop {
                tokio::select! {
                    Some(data) = rx.recv() => self.receive(data, &mut viewers).await,
                    _ = timer.tick() => self.flush(&peer, &mut viewers).await,
                    else => break,
                }
            }
        });
        Ok(WallLive { subscription, task })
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

    async fn receive(&self, data: AppData, viewers: &mut HashMap<PeerKey, live::Viewer>) {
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
        }
        let viewer = viewers.entry(data.from).or_insert_with(live::Viewer::new);
        if is_view {
            viewer.sent = None;
        }
        viewer.dirty = true;
        let notice = if let Err(error) = result {
            viewer.sent = None;
            Some(match error {
                Error::Denied => "operation not allowed",
                Error::Board(BoardError::Generation) => "wall changed; paint again",
                Error::Board(_) | Error::Name => "invalid wall operation",
                Error::Access(_) | Error::Clock => {
                    tracing::error!(?error, "wall operation failed");
                    "wall operation failed"
                }
            })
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

struct CastSubscription(Cancel);

impl Drop for CastSubscription {
    fn drop(&mut self) {
        // release the cast member's temporary app-data listener.
        self.0.cancel();
    }
}

pub fn register_cast_actions(actions: &mut crate::cast::AppActions, authority: PeerKey) {
    let paint = Arc::new(
        move |context: crate::cast::ActionContext,
              args: std::collections::BTreeMap<String, String>| {
            let authority = authority.clone();
            Box::pin(async move {
                let (tx, mut rx) = mpsc::channel::<AppData>(16);
                let from = authority.clone();
                // receive responses only from the authenticated wall authority.
                let subscription = context
                    .peer
                    .for_app(APP)
                    .subscribe(Arc::new(move |data| {
                        if data.from == from && tx.try_send(data.clone()).is_err() {
                            tracing::warn!("cast wall response queue is full or closed");
                        }
                    }))
                    .map_err(|error| error.to_string())?;
                let _subscription = CastSubscription(subscription);
                let request = |op: &str| format!("{}-{op}", Uuid::new_v4());
                let view_id = request("view");
                let mut view = serde_json::json!({ "op": "view", "id": view_id });
                let response = cast_request(&context.peer, &authority, &mut rx, &mut view).await?;
                let generation = response["board"]["generation"]
                    .as_u64()
                    .ok_or("wall snapshot missing generation")?;
                let (x, y, color) = actions::paint(&context.member, &args)?;
                let mut op = serde_json::json!({
                    "op": "paint", "id": request("paint"), "generation": generation,
                    "cells": [{ "x": x, "y": y, "color": color }],
                });
                cast_request(&context.peer, &authority, &mut rx, &mut op).await?;
                Ok(())
            }) as haruspex::testing::peer::ActionFuture
        },
    );
    // keep the cast share action explicit while the app sharing flow is unavailable.
    let share = Arc::new(|_context: crate::cast::ActionContext, _args| {
        Box::pin(async { Err("needs: ACCESS-1-FINISH-2".to_owned()) })
            as haruspex::testing::peer::ActionFuture
    });
    let app = actions.entry("necropolis".to_owned()).or_default();
    app.insert("paint".to_owned(), paint);
    app.insert("share".to_owned(), share);
}

pub async fn register_cast_peer_actions(
    actions: &mut crate::cast::AppActions,
    peer: &PeerCore,
) -> Result<(), String> {
    // bind cast actions to the host's authenticated wall peer key.
    let authority = peer
        .snapshot()
        .await
        .map_err(|error| error.to_string())?
        .social
        .local_peer;
    register_cast_actions(actions, authority);
    Ok(())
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

async fn cast_request(
    peer: &PeerCore,
    authority: &PeerKey,
    rx: &mut mpsc::Receiver<AppData>,
    body: &mut serde_json::Value,
) -> Result<serde_json::Value, String> {
    let id = body["id"]
        .as_str()
        .ok_or("wall request has no id")?
        .to_owned();
    // send as this cast member, never as the wall authority.
    let sent = peer.for_app(APP).send(authority, body.take()).await;
    if sent != AppSend::Delivered {
        return Err(format!("wall request was not delivered: {sent:?}"));
    }
    tokio::time::timeout(Duration::from_secs(20), async {
        while let Some(data) = rx.recv().await {
            if let Some(result) = data.body["results"]
                .as_array()
                .and_then(|results| results.iter().find(|result| result["id"] == id))
            {
                if let Some(error) = result["error"].as_str() {
                    return Err(error.to_owned());
                }
                return Ok(data.body);
            }
        }
        Err("wall response stream closed".to_owned())
    })
    .await
    .map_err(|_| "wall response timed out".to_owned())?
}

// needs: peer.as(app).setStatus
pub trait AppStatus {
    type Error;
    async fn painting(&self) -> Result<(), Self::Error>;
}

#[cfg(test)]
#[path = "authority.test.rs"]
mod tests;
