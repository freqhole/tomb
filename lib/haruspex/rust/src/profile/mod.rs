//! peer presentation and profile storage.

pub mod sqlite;
pub mod store;

pub use store::PeerDirectory;

use serde::{Deserialize, Serialize};

/// a peer's presented profile, separate from authenticated identity claims.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PeerProfile {
    pub node_id: String,
    pub display_name: Option<String>,
    pub alias: Option<String>,
    pub bio: Option<String>,
    pub avatar_blake3: Option<String>,
    pub accent_color: Option<String>,
    pub is_self: bool,
    pub is_hub: bool,
    pub first_seen: i64,
    pub last_seen: i64,
}
