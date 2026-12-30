//! requester-side app memberships, kept in local social storage rather than the sync datasets.

use serde::{Deserialize, Serialize};

use crate::{
    identity::PeerKey,
    record::RecordLimits,
    social::{OpaqueSocialRecord, RecordId, SocialStore, SocialStoreError, UnixMillis},
};

use super::super::{Context, PeerCore, PeerError};

const KIND: &str = "peer_joined_app";
const VERSION: u32 = 1;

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
    if app.is_empty() || app.chars().count() > 256 {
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
    let app: JoinedApp = serde_json::from_value(row.value).ok()?;
    (key(&app.authority, &app.app).ok()? == row.id).then_some(app)
}

async fn list(store: &dyn SocialStore) -> Result<Vec<JoinedApp>, PeerError> {
    let mut tx = store.begin().await?;
    let rows = tx.list_opaque(KIND, RecordLimits::DEFAULT).await;
    tx.rollback_checked().await?;
    Ok(rows?.into_iter().filter_map(decode).collect())
}

pub(super) async fn contains(
    store: &dyn SocialStore,
    authority: &PeerKey,
    app: &str,
) -> Result<bool, PeerError> {
    let id = key(authority, app)?;
    let mut tx = store.begin().await?;
    let row = tx.load_opaque(KIND, &id, RecordLimits::DEFAULT).await;
    tx.rollback_checked().await?;
    Ok(row?.and_then(decode).is_some())
}

async fn change(
    store: &dyn SocialStore,
    authority: &PeerKey,
    app: &str,
    now: UnixMillis,
    join: bool,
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
                return Ok(false);
            }
            let revision = previous.as_ref().map(|row| row.revision);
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
            tx.compare_exchange_opaque(KIND, &id, revision, row, limits)
                .await?;
            Ok(true)
        }
        .await;
        let outcome = match result {
            Ok(true) => tx.commit().await.map(|()| true).map_err(PeerError::from),
            otherwise => {
                tx.rollback_checked().await?;
                otherwise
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
    )
    .await
}

impl PeerCore {
    pub async fn joined_apps(&self) -> Result<Vec<JoinedApp>, PeerError> {
        list(self.inner.options.store.as_ref()).await
    }

    /// removes one local membership without changing the app registry or other authorities.
    pub async fn remove_joined_app(&self, authority: &PeerKey, app: &str) -> Result<(), PeerError> {
        if change(
            self.inner.options.store.as_ref(),
            authority,
            app,
            self.inner.options.clock.now(),
            false,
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
            assert!(
                change(&store, &app.authority, &app.app, app.joined_at, true)
                    .await
                    .unwrap()
            );
        }
        let alice = &fixture[0];
        let later = UnixMillis::new(alice.joined_at.get() + 30).unwrap();
        assert!(!change(&store, &alice.authority, &alice.app, later, true)
            .await
            .unwrap());
        drop(store);
        let store = open();
        assert_eq!(list(&store).await.unwrap(), fixture);
        assert!(contains(&store, &alice.authority, &alice.app)
            .await
            .unwrap());
        assert!(!contains(&store, &alice.authority, "other").await.unwrap());
        assert!(change(&store, &alice.authority, &alice.app, later, false)
            .await
            .unwrap());
        assert!(!contains(&store, &alice.authority, &alice.app)
            .await
            .unwrap());
        assert_eq!(list(&open()).await.unwrap(), fixture[1..]);
    }
}
