//! an inbox store over an owner-bound social store: the adapter, its record
//! kinds and its retrying transaction. record conversion lives in `records`,
//! the `InboxStore` impl in `store`.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use crate::record::{ExtRegistry, RecordLimits};
use crate::social::{SocialStore, SocialStoreError, SocialTransaction};

use super::InboxStoreError;

mod records;
mod store;

const ITEM: &str = "inbox_item";
const APP: &str = "inbox_app";
const MUTE: &str = "inbox_mute";
const MAX_ATTEMPTS: usize = 16;
const ENVELOPE_KEYS: [&str; 5] = ["id", "rev", "updated_at", "deleted_at", "v"];

type Step<'a, T> = Pin<
    Box<
        dyn Future<Output = Result<(Result<T, InboxStoreError>, bool), SocialStoreError>>
            + Send
            + 'a,
    >,
>;

/// an inbox adapter over an owner-bound social store.
pub struct SocialInboxStore {
    store: Arc<dyn SocialStore>,
    limits: RecordLimits,
    registry: ExtRegistry,
    opaque_limits: RecordLimits,
}

impl SocialInboxStore {
    pub(crate) fn for_peer(store: Arc<dyn SocialStore>) -> Self {
        Self::new(
            store,
            RecordLimits::default(),
            ExtRegistry::standard(),
            RecordLimits::new(160_000, 20),
        )
    }

    /// opaque limits bound the entire stored body, separately from record bag limits.
    pub fn new(
        store: Arc<dyn SocialStore>,
        limits: RecordLimits,
        registry: ExtRegistry,
        opaque_limits: RecordLimits,
    ) -> Self {
        Self {
            store,
            limits,
            registry,
            opaque_limits,
        }
    }

    async fn transaction<T, F>(&self, operation: F) -> Result<T, InboxStoreError>
    where
        T: Send + 'static,
        F: for<'a> Fn(&'a mut (dyn SocialTransaction + 'static)) -> Step<'a, T> + Send + Sync,
    {
        for _ in 0..MAX_ATTEMPTS {
            let mut tx = match self.store.begin().await {
                Ok(tx) => tx,
                Err(SocialStoreError::Conflict { .. }) => continue,
                Err(_) => return Err(InboxStoreError::Unavailable),
            };
            let outcome = operation(tx.as_mut()).await;
            match outcome {
                Ok((Ok(value), true)) => match tx.commit().await {
                    Ok(()) => return Ok(value),
                    Err(SocialStoreError::Conflict { .. }) => continue,
                    Err(_) => return Err(InboxStoreError::Unavailable),
                },
                Ok((result, _)) => {
                    tx.rollback_checked()
                        .await
                        .map_err(|_| InboxStoreError::Unavailable)?;
                    return result;
                }
                Err(SocialStoreError::Conflict { .. }) => {
                    tx.rollback_checked()
                        .await
                        .map_err(|_| InboxStoreError::Unavailable)?;
                }
                Err(_) => {
                    tx.rollback_checked()
                        .await
                        .map_err(|_| InboxStoreError::Unavailable)?;
                    return Err(InboxStoreError::Unavailable);
                }
            }
        }
        Err(InboxStoreError::Unavailable)
    }
}
