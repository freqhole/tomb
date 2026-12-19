//! sqlite-backed `PeerDirectory`.
//!
//! `upsert_profile` is a coalesce-based partial upsert (a `None` field
//! never clobbers an existing value), and `is_self`/`is_hub` are one-way
//! ratchets - once set, a plain profile update can never flip them back off.

use async_trait::async_trait;
use sqlx::SqlitePool;

use super::{accent_from_hex, accent_to_hex, PeerDirectory, PeerProfile};
use crate::error::StoreError;
use crate::record::Ext;

pub struct SqlitePeerDirectory {
    pool: SqlitePool,
}

impl SqlitePeerDirectory {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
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
    async fn upsert_profile(&self, profile: PeerProfile) -> Result<PeerProfile, StoreError> {
        let is_self = profile.is_self as i64;
        let is_hub = profile.is_hub as i64;

        if let Some(ext) = &profile.ext {
            checked_ext(ext, "input")?;
        }
        let mut transaction = self.pool.begin_with("BEGIN IMMEDIATE").await?;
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
mod tests {
    use super::*;
    use crate::record::MAX_EXTRA_BYTES;
    use crate::sqlite::test_pool;
    use serde_json::json;

    async fn store() -> SqlitePeerDirectory {
        SqlitePeerDirectory::new(test_pool().await)
    }

    fn profile(node_id: &str) -> PeerProfile {
        PeerProfile {
            node_id: node_id.to_string(),
            display_name: Some("alice".to_string()),
            alias: None,
            bio: Some("hi".to_string()),
            avatar_blake3: None,
            accent_color: Some(0xff00ff),
            ext: None,
            is_self: false,
            is_hub: false,
            first_seen: 1,
            last_seen: 1,
        }
    }

    #[tokio::test]
    async fn upsert_then_get_round_trips() {
        let store = store().await;
        let p = profile("node-a");
        store.upsert_profile(p.clone()).await.unwrap();

        let fetched = store.get_profile("node-a").await.unwrap().unwrap();
        assert_eq!(fetched, p);
    }

    #[tokio::test]
    async fn old_database_migrates_existing_profiles_without_extensions() {
        let dir = tempfile::tempdir().unwrap();
        let options = sqlx::sqlite::SqliteConnectOptions::new()
            .filename(dir.path().join(crate::sqlite::DEFAULT_DB_FILENAME))
            .create_if_missing(true);
        let pool = SqlitePool::connect_with(options).await.unwrap();
        let mut old = sqlx::migrate!("./migrations");
        old.migrations =
            std::borrow::Cow::Owned(old.iter().filter(|m| m.version < 13).cloned().collect());
        old.run(&pool).await.unwrap();
        sqlx::query("INSERT INTO peerz (node_id, display_name, first_seen, last_seen) VALUES ('old', 'alice', 1, 2)")
            .execute(&pool).await.unwrap();
        pool.close().await;
        let pool = crate::sqlite::open(dir.path()).await.unwrap();
        let store = SqlitePeerDirectory::new(pool);
        let profile = store.get_profile("old").await.unwrap().unwrap();
        assert_eq!(profile.display_name.as_deref(), Some("alice"));
        assert_eq!(profile.ext, None);
        assert_eq!(profile.first_seen, 1);
        assert_eq!(profile.last_seen, 2);
    }

    #[tokio::test]
    async fn extension_namespaces_round_trip_and_merge_as_whole_values() {
        let store = store().await;
        let mut ext = Ext::new();
        ext.set("skein", json!({"v": 1, "old": true}));
        ext.set("other", json!({"v": 2, "nested": [1, null]}));
        let original = store
            .upsert_profile(PeerProfile {
                ext: Some(ext),
                is_self: true,
                ..profile("node-a")
            })
            .await
            .unwrap();
        let json = serde_json::to_value(&original).unwrap();
        assert_eq!(json["ext"]["skein"], json!({"v": 1, "old": true}));
        assert_eq!(
            serde_json::from_value::<PeerProfile>(json).unwrap(),
            original
        );
        assert_eq!(
            store.get_profile("node-a").await.unwrap(),
            Some(original.clone())
        );
        assert_eq!(store.get_self().await.unwrap(), Some(original.clone()));
        assert_eq!(store.list_profiles().await.unwrap(), vec![original]);

        let mut ext = Ext::new();
        ext.set("skein", json!({"v": 3}));
        ext.set("third", json!(null));
        let updated = store
            .upsert_profile(PeerProfile {
                ext: Some(ext),
                ..profile("node-a")
            })
            .await
            .unwrap();
        let ext = updated.ext.unwrap();
        assert_eq!(ext.get_raw("skein"), Some(&json!({"v": 3})));
        assert_eq!(
            ext.get_raw("other"),
            Some(&json!({"v": 2, "nested": [1, null]}))
        );
        assert_eq!(ext.get_raw("third"), Some(&json!(null)));
        for update in [None, Some(Ext::new())] {
            let updated = store
                .upsert_profile(PeerProfile {
                    ext: update,
                    ..profile("node-a")
                })
                .await
                .unwrap();
            assert_eq!(updated.ext.as_ref(), Some(&ext));
        }
    }

    #[tokio::test]
    async fn invalid_persisted_extensions_never_get_overwritten() {
        let store = store().await;
        for bad in [
            "not json".to_string(),
            "[]".to_string(),
            format!(r#"{{"large":"{}"}}"#, "x".repeat(MAX_EXTRA_BYTES)),
            r#"{"deep":[[[[[[[[0]]]]]]]]}"#.to_string(),
        ] {
            store.touch("node-a", 1).await.unwrap();
            sqlx::query("UPDATE peerz SET ext = ?1, display_name = 'before', last_seen = 1 WHERE node_id = 'node-a'")
                .bind(&bad).execute(&store.pool).await.unwrap();
            assert!(matches!(
                store.get_profile("node-a").await,
                Err(StoreError::Conflict(_))
            ));
            let mut ext = Ext::new();
            ext.set("skein", json!({"v": 1}));
            for update in [None, Some(ext)] {
                let result = store
                    .upsert_profile(PeerProfile {
                        display_name: Some("after".into()),
                        last_seen: 2,
                        ext: update,
                        ..profile("node-a")
                    })
                    .await;
                assert!(matches!(result, Err(StoreError::Conflict(_))));
                let row: (String, String, i64) = sqlx::query_as(
                    "SELECT ext, display_name, last_seen FROM peerz WHERE node_id = 'node-a'",
                )
                .fetch_one(&store.pool)
                .await
                .unwrap();
                assert_eq!(row, (bad.clone(), "before".into(), 1));
            }
        }
    }

    #[tokio::test]
    async fn invalid_or_oversized_input_and_merged_extensions_are_rejected() {
        let store = store().await;
        let mut existing = Ext::new();
        existing.set("other", json!("x".repeat(MAX_EXTRA_BYTES / 2)));
        store
            .upsert_profile(PeerProfile {
                ext: Some(existing.clone()),
                ..profile("node-a")
            })
            .await
            .unwrap();
        let dropped: Ext = serde_json::from_str("[]").unwrap();
        let mut oversized = Ext::new();
        oversized.set("skein", json!("x".repeat(MAX_EXTRA_BYTES)));
        let mut combined = Ext::new();
        combined.set("skein", json!("y".repeat(MAX_EXTRA_BYTES / 2)));
        let mut deep = Ext::new();
        deep.set("skein", json!([[[[[[[[0]]]]]]]]));
        for ext in [dropped, oversized, combined, deep] {
            let result = store
                .upsert_profile(PeerProfile {
                    display_name: Some("changed".into()),
                    ext: Some(ext),
                    ..profile("node-a")
                })
                .await;
            assert!(matches!(result, Err(StoreError::Conflict(_))));
            let saved = store.get_profile("node-a").await.unwrap().unwrap();
            assert_eq!(saved.ext, Some(existing.clone()));
            assert_eq!(saved.display_name.as_deref(), Some("alice"));
        }
    }

    #[tokio::test]
    async fn upsert_profile_coalesces_partial_updates() {
        let store = store().await;
        store.upsert_profile(profile("node-a")).await.unwrap();

        // a partial update with only display_name set must leave bio/alias
        // /accent_color untouched (coalesce-based partial upsert).
        store
            .upsert_profile(PeerProfile {
                node_id: "node-a".to_string(),
                display_name: Some("alice2".to_string()),
                alias: None,
                bio: None,
                avatar_blake3: None,
                accent_color: None,
                ext: None,
                is_self: false,
                is_hub: false,
                first_seen: 1,
                last_seen: 2,
            })
            .await
            .unwrap();

        let fetched = store.get_profile("node-a").await.unwrap().unwrap();
        assert_eq!(fetched.display_name.as_deref(), Some("alice2"));
        assert_eq!(fetched.bio.as_deref(), Some("hi"));
        assert_eq!(fetched.accent_color, Some(0xff00ff));
        assert_eq!(fetched.last_seen, 2);
    }

    #[tokio::test]
    async fn upsert_profile_first_seen_never_changes() {
        let store = store().await;
        store.upsert_profile(profile("node-a")).await.unwrap();
        store
            .upsert_profile(PeerProfile {
                first_seen: 999,
                ..profile("node-a")
            })
            .await
            .unwrap();

        let fetched = store.get_profile("node-a").await.unwrap().unwrap();
        assert_eq!(fetched.first_seen, 1);
    }

    #[tokio::test]
    async fn is_hub_is_a_one_way_ratchet() {
        let store = store().await;
        store.mark_as_hub("node-a", 1).await.unwrap();
        store
            .upsert_profile(PeerProfile {
                is_hub: false,
                ..profile("node-a")
            })
            .await
            .unwrap();

        let fetched = store.get_profile("node-a").await.unwrap().unwrap();
        assert!(fetched.is_hub, "is_hub must not reset once set");
    }

    #[tokio::test]
    async fn touch_inserts_a_minimal_row_then_updates_last_seen() {
        let store = store().await;
        store.touch("node-a", 1).await.unwrap();
        let fetched = store.get_profile("node-a").await.unwrap().unwrap();
        assert_eq!(fetched.last_seen, 1);
        assert_eq!(fetched.accent_color, None);
        assert!(!fetched.is_self);
        assert!(!fetched.is_hub);

        store.touch("node-a", 5).await.unwrap();
        let fetched = store.get_profile("node-a").await.unwrap().unwrap();
        assert_eq!(fetched.last_seen, 5);
    }

    #[tokio::test]
    async fn get_self_returns_the_is_self_row() {
        let store = store().await;
        store.touch("node-a", 1).await.unwrap();
        store
            .upsert_profile(PeerProfile {
                is_self: true,
                ..profile("node-self")
            })
            .await
            .unwrap();

        let self_profile = store.get_self().await.unwrap().unwrap();
        assert_eq!(self_profile.node_id, "node-self");
    }

    #[tokio::test]
    async fn list_profiles_returns_everything() {
        let store = store().await;
        store.touch("node-a", 1).await.unwrap();
        store.touch("node-b", 2).await.unwrap();

        let profiles = store.list_profiles().await.unwrap();
        assert_eq!(profiles.len(), 2);
    }

    #[tokio::test]
    async fn stored_legacy_hex_values_are_read_as_i64() {
        let store = store().await;
        for (node_id, hex, expected) in [
            ("short", "#abc", 0xabc),
            ("long", "#1234567", 0x1234567),
            ("multiple-prefixes", "###abc", 0xabc),
        ] {
            store.touch(node_id, 1).await.unwrap();
            sqlx::query("UPDATE peerz SET accent_color = ?1 WHERE node_id = ?2")
                .bind(hex)
                .bind(node_id)
                .execute(&store.pool)
                .await
                .unwrap();

            let fetched = store.get_profile(node_id).await.unwrap().unwrap();
            assert_eq!(fetched.accent_color, Some(expected));
        }
    }

    #[tokio::test]
    async fn zero_round_trips_as_the_no_accent_sentinel() {
        let store = store().await;
        store
            .upsert_profile(PeerProfile {
                accent_color: Some(0),
                ..profile("node-a")
            })
            .await
            .unwrap();

        let fetched = store.get_profile("node-a").await.unwrap().unwrap();
        assert_eq!(fetched.accent_color, Some(0));
    }

    #[tokio::test]
    async fn stored_accent_keeps_the_rgb_portion() {
        let store = store().await;
        let fetched = store
            .upsert_profile(PeerProfile {
                accent_color: Some(0x12345678),
                ..profile("node-a")
            })
            .await
            .unwrap();
        assert_eq!(fetched.accent_color, Some(0x345678));

        let stored: Option<String> =
            sqlx::query_scalar("SELECT accent_color FROM peerz WHERE node_id = ?1")
                .bind("node-a")
                .fetch_one(&store.pool)
                .await
                .unwrap();
        assert_eq!(stored.as_deref(), Some("#345678"));
    }

    #[tokio::test]
    async fn clear_accent_color_restores_the_absent_value() {
        let store = store().await;
        store.upsert_profile(profile("node-a")).await.unwrap();

        store.clear_accent_color("node-a").await.unwrap();

        let fetched = store.get_profile("node-a").await.unwrap().unwrap();
        assert_eq!(fetched.accent_color, None);
    }

    #[tokio::test]
    async fn malformed_persisted_accent_is_reported() {
        let store = store().await;
        store.touch("node-a", 1).await.unwrap();
        sqlx::query("UPDATE peerz SET accent_color = '#12xzef' WHERE node_id = ?1")
            .bind("node-a")
            .execute(&store.pool)
            .await
            .unwrap();

        let error = store.get_profile("node-a").await.unwrap_err();
        assert!(
            matches!(error, StoreError::Conflict(message) if message.contains("invalid persisted accent color"))
        );
    }

    #[tokio::test]
    async fn malformed_accent_rolls_back_partial_upsert() {
        let store = store().await;
        store.touch("node-a", 1).await.unwrap();
        sqlx::query(
            "UPDATE peerz SET display_name = 'before', accent_color = '#12xzef' WHERE node_id = ?1",
        )
        .bind("node-a")
        .execute(&store.pool)
        .await
        .unwrap();

        let result = store
            .upsert_profile(PeerProfile {
                display_name: Some("after".to_string()),
                accent_color: None,
                last_seen: 2,
                ..profile("node-a")
            })
            .await;
        assert!(matches!(
            result,
            Err(StoreError::Conflict(message)) if message.contains("invalid persisted accent color")
        ));

        let persisted: (Option<String>, Option<String>, i64) = sqlx::query_as(
            "SELECT display_name, accent_color, last_seen FROM peerz WHERE node_id = ?1",
        )
        .bind("node-a")
        .fetch_one(&store.pool)
        .await
        .unwrap();
        assert_eq!(
            persisted,
            (Some("before".to_string()), Some("#12xzef".to_string()), 1)
        );
    }

    #[test]
    fn accent_conversion_round_trips_and_rejects_malformed_hex() {
        assert_eq!(accent_to_hex(0x12abef), "#12abef");
        assert_eq!(accent_from_hex("#12abef"), Some(0x12abef));
        assert_eq!(accent_from_hex("#abc"), Some(0xabc));
        assert_eq!(accent_from_hex("#1234567"), Some(0x1234567));
        assert_eq!(accent_from_hex("###abc"), Some(0xabc));
        assert_eq!(accent_to_hex(0), "#000000");
        assert_eq!(accent_from_hex("#000000"), Some(0));
        assert_eq!(accent_from_hex("#12xzef"), None);
        assert_eq!(accent_from_hex(""), None);
        assert_eq!(accent_to_hex(0x12345678), "#12345678");
        assert_eq!(accent_from_hex(&accent_to_hex(i64::MIN)), Some(i64::MIN));
    }
}
