//! sqlite-backed `PeerDirectory`.
//!
//! `upsert_profile` is a coalesce-based partial upsert (a `None` field
//! never clobbers an existing value), and `is_self`/`is_hub` are one-way
//! ratchets - once set, a plain profile update can never flip them back off.
//! an empty avatar string is the legacy explicit no-avatar value.

use std::sync::Arc;

use async_trait::async_trait;
use sqlx::SqlitePool;

use super::{accent_from_hex, accent_to_hex, PeerDirectory, PeerProfile};
use crate::error::StoreError;
use crate::identity::PeerKey;
use crate::record::Ext;
use crate::social::{PolicyBounds, ProfileRules, SocialPolicy};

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

#[async_trait]
impl PeerDirectory for SqlitePeerDirectory {
    async fn upsert_profile(&self, mut profile: PeerProfile) -> Result<PeerProfile, StoreError> {
        let mut transaction = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let rules = match &self.rules {
            RulesSource::Fixed(rules) => *rules,
            RulesSource::Social {
                owner,
                bounds,
                app_rules,
            } => {
                let policy = crate::social::load_policy_in_transaction(&mut transaction, owner)
                    .await
                    .map_err(|error| {
                        StoreError::Conflict(format!("could not load profile policy: {error}"))
                    })?;
                let mut effective_bounds = bounds.clone();
                effective_bounds.profile_rules = effective_bounds
                    .profile_rules
                    .intersect(&app_rules.profile_rules(&policy)?);
                let effective = crate::social::effective_policy(&policy, &effective_bounds)
                    .map_err(|error| {
                        StoreError::Conflict(format!("invalid profile policy: {error}"))
                    })?;
                effective.profile_rules
            }
        };
        if let Some(name) = &profile.display_name {
            profile.display_name = Some(
                rules
                    .validate_display_name(name)
                    .map_err(|error| StoreError::Conflict(error.to_string()))?,
            );
        }
        if let Some(bio) = &profile.bio {
            profile.bio = Some(
                rules
                    .validate_bio(bio)
                    .map_err(|error| StoreError::Conflict(error.to_string()))?,
            );
        }
        if let Some(hash) = profile
            .avatar_blake3
            .as_ref()
            .filter(|value| !value.is_empty())
        {
            let result = if hash.starts_with("data:") {
                rules.validate_avatar(hash)
            } else {
                rules.validate_avatar(&format!("blake3:{hash}"))
            };
            result.map_err(|error| StoreError::Conflict(error.to_string()))?;
        }
        let is_self = profile.is_self as i64;
        let is_hub = profile.is_hub as i64;

        if let Some(ext) = &profile.ext {
            checked_ext(ext, "input")?;
        }
        let stored: Option<Option<String>> =
            sqlx::query_scalar("SELECT ext FROM peerz WHERE node_id = ?1")
                .bind(&profile.node_id)
                .fetch_optional(&mut *transaction)
                .await?;
        let mut ext = stored
            .flatten()
            .as_deref()
            .map(parse_persisted_ext)
            .transpose()?;
        if let Some(incoming) = &profile.ext {
            let merged = ext.get_or_insert_with(Ext::new);
            for (namespace, value) in incoming.namespaces() {
                merged.set(namespace.clone(), value.clone());
            }
        }
        let ext = ext
            .as_ref()
            .map(|ext| checked_ext(ext, "merged"))
            .transpose()?;
        let row: PeerRow = sqlx::query_as(
            r#"
            INSERT INTO peerz (node_id, display_name, alias, bio, avatar_blake3, accent_color, is_self, is_hub, first_seen, last_seen, ext)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
            ON CONFLICT(node_id) DO UPDATE SET
                display_name  = COALESCE(excluded.display_name,  peerz.display_name),
                alias         = COALESCE(excluded.alias,         peerz.alias),
                bio           = COALESCE(excluded.bio,           peerz.bio),
                avatar_blake3 = COALESCE(excluded.avatar_blake3, peerz.avatar_blake3),
                accent_color  = COALESCE(excluded.accent_color,  peerz.accent_color),
                is_self       = MAX(excluded.is_self, peerz.is_self),
                is_hub        = MAX(excluded.is_hub, peerz.is_hub),
                ext           = excluded.ext,
                last_seen     = excluded.last_seen
            RETURNING node_id, display_name, alias, bio, avatar_blake3, accent_color,
                      is_self, is_hub, first_seen, last_seen, ext
            "#,
        )
        .bind(&profile.node_id)
        .bind(&profile.display_name)
        .bind(&profile.alias)
        .bind(&profile.bio)
        .bind(&profile.avatar_blake3)
        .bind(profile.accent_color.map(accent_to_storage))
        .bind(is_self)
        .bind(is_hub)
        .bind(profile.first_seen)
        .bind(profile.last_seen)
        .bind(ext)
        .fetch_one(&mut *transaction)
        .await?;

        let profile = match row.try_into() {
            Ok(profile) => profile,
            Err(error) => {
                transaction.rollback().await?;
                return Err(error);
            }
        };
        transaction.commit().await?;
        Ok(profile)
    }

    async fn touch(&self, node_id: &str, last_seen: i64) -> Result<(), StoreError> {
        sqlx::query(
            r#"
            INSERT INTO peerz (node_id, first_seen, last_seen, is_self, is_hub)
            VALUES (?1, ?2, ?2, 0, 0)
            ON CONFLICT(node_id) DO UPDATE SET last_seen = excluded.last_seen
            "#,
        )
        .bind(node_id)
        .bind(last_seen)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    async fn mark_as_hub(&self, node_id: &str, last_seen: i64) -> Result<(), StoreError> {
        sqlx::query(
            r#"
            INSERT INTO peerz (node_id, first_seen, last_seen, is_self, is_hub)
            VALUES (?1, ?2, ?2, 0, 1)
            ON CONFLICT(node_id) DO UPDATE SET is_hub = 1
            "#,
        )
        .bind(node_id)
        .bind(last_seen)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    async fn get_profile(&self, node_id: &str) -> Result<Option<PeerProfile>, StoreError> {
        let row: Option<PeerRow> = sqlx::query_as(
            r#"
            SELECT node_id, display_name, alias, bio, avatar_blake3, accent_color,
                   is_self, is_hub, first_seen, last_seen, ext
            FROM peerz WHERE node_id = ?1
            "#,
        )
        .bind(node_id)
        .fetch_optional(&self.pool)
        .await?;

        row.map(TryInto::try_into).transpose()
    }

    async fn get_self(&self) -> Result<Option<PeerProfile>, StoreError> {
        let row: Option<PeerRow> = sqlx::query_as(
            r#"
            SELECT node_id, display_name, alias, bio, avatar_blake3, accent_color,
                   is_self, is_hub, first_seen, last_seen, ext
            FROM peerz WHERE is_self = 1 LIMIT 1
            "#,
        )
        .fetch_optional(&self.pool)
        .await?;

        row.map(TryInto::try_into).transpose()
    }

    async fn list_profiles(&self) -> Result<Vec<PeerProfile>, StoreError> {
        let rows: Vec<PeerRow> = sqlx::query_as(
            r#"
            SELECT node_id, display_name, alias, bio, avatar_blake3, accent_color,
                   is_self, is_hub, first_seen, last_seen, ext
            FROM peerz ORDER BY last_seen DESC
            "#,
        )
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter().map(TryInto::try_into).collect()
    }

    async fn clear_alias(&self, node_id: &str) -> Result<(), StoreError> {
        sqlx::query("UPDATE peerz SET alias = NULL WHERE node_id = ?1")
            .bind(node_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    async fn clear_display_name(&self, node_id: &str) -> Result<(), StoreError> {
        sqlx::query("UPDATE peerz SET display_name = NULL WHERE node_id = ?1")
            .bind(node_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    async fn clear_bio(&self, node_id: &str) -> Result<(), StoreError> {
        sqlx::query("UPDATE peerz SET bio = NULL WHERE node_id = ?1")
            .bind(node_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    async fn clear_avatar(&self, node_id: &str) -> Result<(), StoreError> {
        sqlx::query("UPDATE peerz SET avatar_blake3 = NULL WHERE node_id = ?1")
            .bind(node_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    async fn clear_accent_color(&self, node_id: &str) -> Result<(), StoreError> {
        sqlx::query("UPDATE peerz SET accent_color = NULL WHERE node_id = ?1")
            .bind(node_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests;
