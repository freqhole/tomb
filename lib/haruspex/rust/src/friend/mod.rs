//! friend relationships and storage.

pub mod sqlite;
pub mod store;

pub use crate::identity::PeerKeyStatus;
pub use store::{FriendDirection, FriendEdge, FriendStatus, FriendStore, FRIEND_EDGE_V};
