//! sqlite-backed `PeerDirectory`.
//!
//! `upsert_profile` is a coalesce-based partial upsert (a `None` field
//! never clobbers an existing value), and `is_self`/`is_hub` are one-way
//! ratchets - once set, a plain profile update can never flip them back off.
//! an empty avatar string is the legacy explicit no-avatar value.

use std::sync::Arc;

use sqlx::SqlitePool;

use super::{accent_from_hex, accent_to_hex, PeerProfile};
use crate::error::StoreError;
use crate::identity::PeerKey;
use crate::record::Ext;
use crate::social::{PolicyBounds, ProfileRules, SocialPolicy};

mod store;

/// obtains app-owned limits from the same policy snapshot used by the writer.
///
/// implementations must validate their namespace and return an error for
/// malformed or unsupported rules rather than silently relaxing limits.
pub trait AppProfileRulesSource: Send + Sync {
    fn profile_rules(&self, policy: &SocialPolicy) -> Result<ProfileRules, StoreError>;
}

impl AppProfileRulesSource for ProfileRules {
    fn profile_rules(&self, _policy: &SocialPolicy) -> Result<ProfileRules, StoreError> {
        Ok(*self)
    }
}

pub struct SqlitePeerDirectory {
    pool: SqlitePool,
    rules: RulesSource,
}

enum RulesSource {
    Fixed(ProfileRules),
    Social {
        owner: PeerKey,
        bounds: Box<PolicyBounds>,
        app_rules: Arc<dyn AppProfileRulesSource>,
    },
}

impl SqlitePeerDirectory {
    /// uses shared defaults without reading a persisted social policy.
    pub fn new(pool: SqlitePool) -> Self {
        Self::with_rules(pool, ProfileRules::default())
    }

    /// uses fixed rules without reading a persisted social policy.
    pub fn with_rules(pool: SqlitePool, rules: ProfileRules) -> Self {
        Self {
            pool,
            rules: RulesSource::Fixed(rules),
        }
    }

    /// reads the owner's policy in the same transaction as each profile write.
    pub fn with_social_policy(
        pool: SqlitePool,
        owner: PeerKey,
        bounds: PolicyBounds,
        app_rules: ProfileRules,
    ) -> Self {
        Self::with_social_policy_source(pool, owner, bounds, Arc::new(app_rules))
    }

    /// obtains app-owned limits from the current policy on every write.
    pub fn with_social_policy_source(
        pool: SqlitePool,
        owner: PeerKey,
        bounds: PolicyBounds,
        app_rules: Arc<dyn AppProfileRulesSource>,
    ) -> Self {
        Self {
            pool,
            rules: RulesSource::Social {
                owner,
                bounds: Box::new(bounds),
                app_rules,
            },
        }
    }
}

fn accent_to_storage(color: i64) -> String {
    accent_to_hex(color & 0xff_ffff)
}

#[derive(sqlx::FromRow)]
struct PeerRow {
    node_id: String,
    display_name: Option<String>,
    alias: Option<String>,
    bio: Option<String>,
    avatar_blake3: Option<String>,
    accent_color: Option<String>,
    ext: Option<String>,
    is_self: i64,
    is_hub: i64,
    first_seen: i64,
    last_seen: i64,
}

impl TryFrom<PeerRow> for PeerProfile {
    type Error = StoreError;

    fn try_from(row: PeerRow) -> Result<Self, Self::Error> {
        let accent_color = row
            .accent_color
            .map(|hex| {
                accent_from_hex(&hex).ok_or_else(|| {
                    StoreError::Conflict(format!("invalid persisted accent color: {hex}"))
                })
            })
            .transpose()?;
        let ext = row.ext.as_deref().map(parse_persisted_ext).transpose()?;

        Ok(PeerProfile {
            node_id: row.node_id,
            display_name: row.display_name,
            alias: row.alias,
            bio: row.bio,
            avatar_blake3: row.avatar_blake3,
            accent_color,
            ext,
            is_self: row.is_self != 0,
            is_hub: row.is_hub != 0,
            first_seen: row.first_seen,
            last_seen: row.last_seen,
        })
    }
}

fn checked_ext(ext: &Ext, context: &str) -> Result<String, StoreError> {
    if ext.was_dropped() {
        return Err(StoreError::Conflict(format!(
            "invalid {context} extension bag"
        )));
    }
    let json = serde_json::to_string(ext)?;
    let checked: Ext = serde_json::from_str(&json)?;
    if checked.was_dropped() {
        return Err(StoreError::Conflict(format!(
            "invalid {context} extension bag"
        )));
    }
    Ok(json)
}

fn parse_persisted_ext(json: &str) -> Result<Ext, StoreError> {
    let ext: Ext = serde_json::from_str(json)
        .map_err(|_| StoreError::Conflict("invalid persisted extension bag".into()))?;
    if ext.was_dropped() {
        return Err(StoreError::Conflict(
            "invalid persisted extension bag".into(),
        ));
    }
    Ok(ext)
}

#[cfg(test)]
mod tests;
