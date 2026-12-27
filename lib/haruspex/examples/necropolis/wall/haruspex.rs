#[path = "board.rs"]
mod board;

use std::{
    path::Path,
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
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
    peer::{AppError, AppRegistration, PeerCore},
    social::{Scope, ScopedVerb, Verb},
};
use tokio::sync::Mutex;
use uuid::Uuid;

pub use board::{Board, BoardError, Image};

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

#[derive(Debug)]
pub enum Operation {
    View,
    Paint {
        generation: u64,
        x: usize,
        y: usize,
        color: String,
    },
    PaintBatch {
        generation: u64,
        cells: Vec<Paint>,
    },
    Reset {
        generation: u64,
        image: Image,
    },
}

#[derive(Debug)]
pub struct Paint {
    pub x: usize,
    pub y: usize,
    pub color: String,
}

#[derive(Debug)]
pub struct View {
    pub board: Board,
    pub can_paint: bool,
    pub can_reset: bool,
}

#[derive(Debug)]
pub enum Error {
    Denied,
    Access(haruspex::error::StoreError),
    Board(BoardError),
    Clock,
}

struct State {
    board: Board,
    sequence: u64,
}

pub struct WallAuthority {
    evaluator: AclEvaluator,
    actions: ActionScopes,
    commit_lock: Arc<Mutex<()>>,
    state: Mutex<State>,
}

impl WallAuthority {
    /// all writers of the resource's grants and access groups must hold `commit_lock`.
    pub fn new(evaluator: AclEvaluator, commit_lock: Arc<Mutex<()>>) -> Result<Self, BoardError> {
        Ok(Self {
            evaluator,
            actions: actions(),
            commit_lock,
            state: Mutex::new(State {
                board: Board::new(Image::Logo, 0)?,
                sequence: 0,
            }),
        })
    }

    /// `caller` must come from the authenticated device-to-identity binding, not request data.
    pub async fn apply(&self, op: Operation, caller: &Caller) -> Result<View, Error> {
        let _commit = self.commit_lock.lock().await;
        let mut state = self.state.lock().await;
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
            .map_err(Error::Access)?
            .ok_or(Error::Denied)?;
        let allows = |name, verb| access.allows(&Scope::action(name), verb);
        let can_paint = allows("wall:paint", Verb::Write);
        let can_reset = allows("wall:reset", Verb::Write) && access.role.is_admin();
        if !allows("wall:view", Verb::Read) {
            return Err(Error::Denied);
        }
        match op {
            Operation::View => {}
            Operation::Paint {
                generation,
                x,
                y,
                color,
            } => Self::paint(
                &mut state,
                generation,
                vec![Paint { x, y, color }],
                can_paint,
            )?,
            Operation::PaintBatch { generation, cells } => {
                Self::paint(&mut state, generation, cells, can_paint)?;
            }
            Operation::Reset { generation, image } => {
                if !can_reset {
                    return Err(Error::Denied);
                }
                if generation != state.board.generation {
                    return Err(Error::Board(BoardError::Generation));
                }
                state.board.reset(image).map_err(Error::Board)?;
                state.sequence = 0;
            }
        }
        Ok(View {
            board: state.board.clone(),
            can_paint,
            can_reset,
        })
    }

    fn paint(
        state: &mut State,
        generation: u64,
        cells: Vec<Paint>,
        can_paint: bool,
    ) -> Result<(), Error> {
        if !can_paint {
            return Err(Error::Denied);
        }
        if cells.is_empty() || cells.len() > state.board.cells.len() {
            return Err(Error::Board(BoardError::Batch));
        }
        let mut board = state.board.clone();
        let mut sequence = state.sequence;
        for cell in cells {
            sequence = sequence
                .checked_add(1)
                .ok_or(Error::Board(BoardError::Sequence))?;
            board
                .paint(generation, cell.x, cell.y, &cell.color, sequence)
                .map_err(Error::Board)?;
        }
        state.board = board;
        state.sequence = sequence;
        Ok(())
    }
}

// needs: peer.as(app) app data
pub trait AppData {
    type Error;
    async fn publish(&self, view: &View) -> Result<(), Self::Error>;
}

// needs: peer.as(app).setStatus
pub trait AppStatus {
    type Error;
    async fn painting(&self) -> Result<(), Self::Error>;
}

#[cfg(test)]
#[path = "authority.test.rs"]
mod tests;
