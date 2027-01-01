use std::ops::AsyncFnOnce;

use tokio::sync::Mutex;

use super::board::{Board, BoardError, Image};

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
    Rename {
        name: String,
    },
    InitializeName {
        username: String,
    },
}

#[derive(Debug)]
pub struct Paint {
    pub x: usize,
    pub y: usize,
    pub color: String,
}

#[derive(Debug, Clone)]
pub struct View {
    pub board: Board,
    pub name: String,
    pub revision: u64,
    pub can_paint: bool,
    pub can_reset: bool,
    pub can_share: bool,
}

impl View {
    pub fn packed_snapshot(&self) -> Result<serde_json::Value, BoardError> {
        Ok(serde_json::json!({
            "board": self.board.packed_snapshot()?,
            "name": self.name,
            "revision": self.revision,
            "canPaint": self.can_paint,
            "canReset": self.can_reset,
            "canShare": self.can_share,
        }))
    }
}

#[derive(Debug)]
pub enum Error {
    Denied,
    Access(String),
    Board(BoardError),
    Clock,
    Name,
    Storage(String),
}

pub(super) const MAX_TITLE_CHARS: usize = 128;

pub(super) fn valid_name(name: &str, max_chars: usize) -> bool {
    !name.is_empty() && name.chars().count() <= max_chars && !name.chars().any(char::is_control)
}

#[derive(Clone, Copy)]
pub(crate) struct Access {
    pub(crate) can_view: bool,
    pub(crate) can_paint: bool,
    pub(crate) can_reset: bool,
    pub(crate) can_rename: bool,
    pub(crate) can_share: bool,
}

struct State {
    board: Board,
    sequence: u64,
    revision: u64,
    name: Option<String>,
}

pub(crate) struct WallEngine {
    state: Mutex<State>,
    seed_source: Box<dyn Fn() -> u32 + Send + Sync>,
}

impl WallEngine {
    pub(crate) fn new(
        name: Option<String>,
        seed_source: impl Fn() -> u32 + Send + Sync + 'static,
    ) -> Result<Self, BoardError> {
        let seed = seed_source();
        Ok(Self {
            state: Mutex::new(State {
                board: Board::new(Image::Logo, 0, seed)?,
                sequence: 0,
                revision: 0,
                name,
            }),
            seed_source: Box::new(seed_source),
        })
    }

    pub(crate) async fn apply(
        &self,
        op: Operation,
        access: Access,
        save_name: impl AsyncFnOnce(&str, bool) -> Result<(), Error>,
    ) -> Result<View, Error> {
        let mut state = self.state.lock().await;
        if !access.can_view {
            return Err(Error::Denied);
        }
        let can_paint = access.can_paint;
        let can_reset = access.can_reset;
        let can_share = access.can_share;
        let changed = !matches!(&op, Operation::View)
            && !(matches!(&op, Operation::InitializeName { .. }) && state.name.is_some());
        let next_revision = if changed {
            Some(
                state
                    .revision
                    .checked_add(1)
                    .filter(|n| *n <= 9_007_199_254_740_991)
                    .ok_or(Error::Board(BoardError::Sequence))?,
            )
        } else {
            None
        };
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
                state
                    .board
                    .reset(image, (self.seed_source)())
                    .map_err(Error::Board)?;
                state.sequence = 0;
            }
            Operation::Rename { name } => {
                if !access.can_rename {
                    return Err(Error::Denied);
                }
                let name = name.trim();
                if !valid_name(name, MAX_TITLE_CHARS) {
                    return Err(Error::Name);
                }
                save_name(name, state.name.is_some()).await?;
                state.name = Some(name.to_owned());
            }
            Operation::InitializeName { username } => {
                if !can_reset {
                    return Err(Error::Denied);
                }
                if state.name.is_none() {
                    let username = username.trim();
                    if !valid_name(username, 120) {
                        return Err(Error::Name);
                    }
                    let name = format!("{username}'s wall");
                    save_name(&name, false).await?;
                    state.name = Some(name);
                }
            }
        }
        if let Some(revision) = next_revision {
            state.revision = revision;
        }
        Ok(View {
            board: state.board.clone(),
            name: state
                .name
                .clone()
                .unwrap_or_else(|| "owner's wall".to_owned()),
            revision: state.revision,
            can_paint,
            can_reset,
            can_share,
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
        if cells.is_empty() || cells.len() > 512 {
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
