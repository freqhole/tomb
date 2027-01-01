//! requester-side app inventory; sharing it with an own device does not grant app access.

use serde::{Deserialize, Serialize};

use crate::{
    identity::PeerKey,
    record::RecordLimits,
    social::{OpaqueSocialRecord, RecordId, SocialStore, SocialStoreError, UnixMillis},
    sync::messages::JOINED_APP_KIND as KIND,
};

use super::super::{Context, PeerCore, PeerError};

pub(in crate::peer::core) const VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize, zod_gen_derive::ZodSchema)]
#[non_exhaustive]
pub struct JoinedApp {
    pub authority: PeerKey,
    pub app: String,
    pub joined_at: UnixMillis,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

fn key(authority: &PeerKey, app: &str) -> Result<RecordId, PeerError> {
    if app.is_empty()
        || app.chars().count() > crate::protocol::kinds::app_membership::MAX_APP_ID_CHARS
    {
        return Err(PeerError::Invalid("invalid joined app id"));
    }
    let authority = authority
        .canonical_text()
        .map_err(|_| PeerError::Invalid("invalid joined app authority"))?;
    RecordId::new(format!("{authority}/{app}")).map_err(PeerError::Invalid)
}

fn decode(row: OpaqueSocialRecord) -> Option<JoinedApp> {
    if row.v != VERSION || row.deleted_at.is_some() {
        return None;
    }
    checked_value(row.id.as_str(), &row.value)
}

pub(in crate::peer::core) fn checked_value(
    id: &str,
    value: &serde_json::Value,
) -> Option<JoinedApp> {
    let app = JoinedApp::deserialize(value).ok()?;
    (key(&app.authority, &app.app).ok()?.as_str() == id).then_some(app)
}

pub(in crate::peer::core) async fn list(
    store: &dyn SocialStore,
) -> Result<Vec<JoinedApp>, PeerError> {
    let mut tx = store.begin().await?;
    let rows = tx.list_opaque(KIND, RecordLimits::DEFAULT).await;
    tx.rollback_checked().await?;
    Ok(rows?.into_iter().filter_map(decode).collect())
}

/// the live joined apps inside the caller's transaction, strictly: a retained tombstone is
/// skipped, but a live row of another version or with an invalid value is an error, so a
/// backup cannot pass off a partial inventory as complete.
#[cfg(feature = "backup")]
pub(in crate::peer::core) async fn list_in(
    tx: &mut dyn crate::social::SocialTransaction,
) -> Result<Vec<JoinedApp>, PeerError> {
    let mut apps = Vec::new();
    for row in tx.list_opaque(KIND, RecordLimits::DEFAULT).await? {
        if row.deleted_at.is_some() {
            continue;
        }
        let app = (row.v == VERSION)
            .then(|| checked_value(row.id.as_str(), &row.value))
            .flatten()
            .ok_or(PeerError::Invalid("unreadable joined app record"))?;
        apps.push(app);
    }
    Ok(apps)
}

pub(super) async fn contains(
    store: &dyn SocialStore,
    authority: &PeerKey,
    app: &str,
) -> Result<bool, PeerError> {
    Ok(revision(store, authority, app).await?.is_some())
}

pub(super) async fn revision(
    store: &dyn SocialStore,
    authority: &PeerKey,
    app: &str,
) -> Result<Option<u64>, PeerError> {
    let id = key(authority, app)?;
    let mut tx = store.begin().await?;
    let row = tx.load_opaque(KIND, &id, RecordLimits::DEFAULT).await;
    tx.rollback_checked().await?;
    Ok(row?.and_then(|row| {
        let revision = row.revision;
        decode(row).map(|_| revision)
    }))
}

async fn change(
    store: &dyn SocialStore,
    authority: &PeerKey,
    app: &str,
    now: UnixMillis,
    join: bool,
    sync: Option<&Context>,
    expected_revision: Option<u64>,
) -> Result<bool, PeerError> {
    let id = key(authority, app)?;
    let limits = RecordLimits::DEFAULT;
    for _ in 0..16 {
        let mut tx = store.begin().await?;
        let result = async {
            let previous = tx.load_opaque(KIND, &id, limits).await?;
            if previous.as_ref().is_some_and(|row| row.v != VERSION) {
                return Err(PeerError::Invalid("unsupported joined app record version"));
            }
            if previous
                .as_ref()
                .is_some_and(|row| row.deleted_at.is_none())
                == join
            {
                return Ok((false, None));
            }
            let revision = previous.as_ref().map(|row| row.revision);
            if expected_revision.is_some_and(|expected| revision != Some(expected)) {
                return Ok((false, None));
            }
            let now_ms = now.get();
            let value = if join {
                serde_json::to_value(JoinedApp {
                    authority: authority.clone(),
                    app: app.to_owned(),
                    joined_at: now,
                    title: None,
                })?
            } else {
                serde_json::Value::Null
            };
            let row = OpaqueSocialRecord::new(
                KIND.to_owned(),
                id.clone(),
                revision.map_or(0, |rev| rev + 1),
                now_ms,
                (!join).then_some(now_ms),
                VERSION,
                value,
            )
            .map_err(PeerError::Invalid)?;
            let stamp = match sync {
                Some(ctx) if ctx.sync_options().is_some() => Some(
                    ctx.stamp_joined_app(tx.as_mut(), previous.as_ref(), &row, now)
                        .await?,
                ),
                _ => None,
            };
            tx.compare_exchange_opaque(KIND, &id, revision, row, limits)
                .await?;
            Ok((true, stamp))
        }
        .await;
        let outcome = match result {
            Ok((true, stamp)) => tx
                .commit()
                .await
                .map(|()| {
                    if let (Some(ctx), Some(stamp)) = (sync, stamp) {
                        ctx.queue_sync(vec![stamp]);
                    }
                    true
                })
                .map_err(PeerError::from),
            otherwise => {
                tx.rollback_checked().await?;
                otherwise.map(|_| false)
            }
        };
        if !matches!(
            outcome,
            Err(PeerError::Social(crate::social::SocialError::Store(
                SocialStoreError::Conflict { .. }
            )))
        ) {
            return outcome;
        }
    }
    Err(PeerError::Invalid("joined app store remained busy"))
}

pub(in crate::peer::core) async fn accept(
    ctx: &Context,
    authority: &PeerKey,
    app: &str,
) -> Result<bool, PeerError> {
    change(
        ctx.options.store.as_ref(),
        authority,
        app,
        ctx.options.clock.now(),
        true,
        Some(ctx),
        None,
    )
    .await
}

pub(super) async fn forget_if_current(
    ctx: &Context,
    authority: &PeerKey,
    app: &str,
    revision: u64,
) -> Result<bool, PeerError> {
    let removed = change(
        ctx.options.store.as_ref(),
        authority,
        app,
        ctx.options.clock.now(),
        false,
        Some(ctx),
        Some(revision),
    )
    .await?;
    if removed {
        ctx.changed();
    }
    Ok(removed)
}

impl PeerCore {
    pub async fn joined_apps(&self) -> Result<Vec<JoinedApp>, PeerError> {
        list(self.inner.options.store.as_ref()).await
    }

    /// removes one local membership without changing the app registry or other authorities; a
    /// restored app still waiting for its host is dropped for good instead.
    pub async fn remove_joined_app(&self, authority: &PeerKey, app: &str) -> Result<(), PeerError> {
        #[cfg(feature = "backup")]
        if self.inner.drop_waiting_app(authority, app).await? {
            self.inner.changed();
        }
        if change(
            self.inner.options.store.as_ref(),
            authority,
            app,
            self.inner.options.clock.now(),
            false,
            Some(&self.inner),
            None,
        )
        .await?
        {
            self.inner.changed();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{identity::Ed25519Signer, social::SqliteSocialStore};

    #[tokio::test]
    async fn joined_apps_persist_separately_and_remove_one_authority() {
        let fixture: Vec<JoinedApp> =
            serde_json::from_str(include_str!("../../../../fixtures/access/joined-apps.json"))
                .unwrap();
        let owner = Ed25519Signer::from_seed(&[3; 32]).key().clone();
        let pool = crate::sqlite::test_pool().await;
        let open = || SqliteSocialStore::new(pool.clone(), owner.clone()).unwrap();
        let store = open();
        for app in &fixture {
            assert!(change(
                &store,
                &app.authority,
                &app.app,
                app.joined_at,
                true,
                None,
                None
            )
            .await
            .unwrap());
        }
        let alice = &fixture[0];
        let later = UnixMillis::new(alice.joined_at.get() + 30).unwrap();
        assert!(!change(
            &store,
            &alice.authority,
            &alice.app,
            later,
            true,
            None,
            None
        )
        .await
        .unwrap());
        drop(store);
        let store = open();
        assert_eq!(list(&store).await.unwrap(), fixture);
        assert!(contains(&store, &alice.authority, &alice.app)
            .await
            .unwrap());
        assert!(!contains(&store, &alice.authority, "other").await.unwrap());
        assert!(change(
            &store,
            &alice.authority,
            &alice.app,
            later,
            false,
            None,
            None
        )
        .await
        .unwrap());
        assert!(!contains(&store, &alice.authority, &alice.app)
            .await
            .unwrap());
        assert_eq!(list(&open()).await.unwrap(), fixture[1..]);
    }
}
