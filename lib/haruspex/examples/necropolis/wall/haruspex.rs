#[path = "board.rs"]
mod board;

use std::{
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

use haruspex::{
    acl::{AclEvaluator, ActionScope, ActionScopes, Caller, Resource, Role},
    peer::{AppError, AppRegistration, PeerCore},
    social::{Scope, ScopedVerb, Verb},
};
use tokio::sync::Mutex;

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

#[derive(Debug)]
pub enum Operation {
    View,
    Paint {
        generation: u64,
        x: usize,
        y: usize,
        color: String,
    },
    Reset {
        generation: u64,
        image: Image,
    },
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
            } => {
                if !can_paint {
                    return Err(Error::Denied);
                }
                let sequence = state
                    .sequence
                    .checked_add(1)
                    .ok_or(Error::Board(BoardError::Sequence))?;
                state
                    .board
                    .paint(generation, x, y, &color, sequence)
                    .map_err(Error::Board)?;
                state.sequence = sequence;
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
