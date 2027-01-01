//! a read-only report of the haruspex data this peer has stored in its selected local stores:
//! the exact persisted payload bytes (JSON text as UTF-8, picture data, sealed state), not disk
//! size. SQLite pages, indexes, WAL and free space, host-composed relay/knock stores, other
//! owners' rows, and rows of kinds this build does not attribute are left out. nothing here
//! deletes anything.

use std::collections::BTreeMap;

use serde::Serialize;
use zod_gen_derive::ZodSchema;

use crate::social::{STORED_DECISION_CLAIMS, STORED_RATE_WINDOWS};

use super::{PeerCore, PeerError};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, ZodSchema)]
#[non_exhaustive]
pub enum StorageKind {
    #[serde(rename = "profile")]
    Profile,
    #[serde(rename = "chat")]
    Chat,
    #[serde(rename = "apps")]
    Apps,
    #[serde(rename = "relay")]
    Relay,
    #[serde(rename = "backup")]
    Backup,
    #[serde(rename = "cache")]
    Cache,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ZodSchema)]
#[non_exhaustive]
pub struct StorageKindUsage {
    pub kind: StorageKind,
    pub bytes: u64,
}

/// every kind, in a fixed order; `totalBytes` is their sum. there is no capacity: the stores
/// cannot know it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ZodSchema)]
#[non_exhaustive]
pub struct StorageReport {
    #[serde(rename = "totalBytes")]
    pub total_bytes: u64,
    pub kinds: Vec<StorageKindUsage>,
}

#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum StorageReportError {
    /// a selected store does not measure what it holds; no partial total is given.
    #[error("the {0} store does not measure its stored data")]
    NotAvailable(&'static str),
    #[error(transparent)]
    Failed(#[from] PeerError),
}

/// the social row kinds this build attributes; any other kind is not counted.
const SOCIAL_KINDS: &[(&str, StorageKind)] = &[
    ("own_profile", StorageKind::Profile),
    ("peer_core_own_ext", StorageKind::Profile),
    ("peer_core_friend_ext", StorageKind::Profile),
    ("peer_core_friend_status", StorageKind::Profile),
    ("friend_edge", StorageKind::Profile),
    ("pending_request", StorageKind::Profile),
    ("outbound_request", StorageKind::Profile),
    ("social_policy", StorageKind::Profile),
    ("peer_group", StorageKind::Profile),
    ("peer_group_membership", StorageKind::Profile),
    ("peer_core_index", StorageKind::Profile),
    ("peer_core_setting", StorageKind::Profile),
    ("peer_settings", StorageKind::Profile),
    ("ignored_identity", StorageKind::Profile),
    ("peer_core_sync_rows", StorageKind::Profile),
    ("sync_notices", StorageKind::Profile),
    ("sync_clock", StorageKind::Profile),
    ("device_activity", StorageKind::Profile),
    ("inbox_item", StorageKind::Profile),
    ("inbox_mute", StorageKind::Profile),
    ("inbox_entry_state", StorageKind::Profile),
    (STORED_RATE_WINDOWS, StorageKind::Profile),
    (STORED_DECISION_CLAIMS, StorageKind::Profile),
    ("chat_thread", StorageKind::Chat),
    ("chat_message", StorageKind::Chat),
    ("chat_marks", StorageKind::Chat),
    ("chat_out", StorageKind::Chat),
    ("chat_waiting", StorageKind::Chat),
    ("chat_unknown", StorageKind::Chat),
    ("chat_read", StorageKind::Chat),
    ("chat_mute", StorageKind::Chat),
    ("chat_clear", StorageKind::Chat),
    ("app_grant", StorageKind::Apps),
    ("peer_joined_app", StorageKind::Apps),
    ("inbox_app", StorageKind::Apps),
    ("relay_queue_item", StorageKind::Relay),
    ("relayed_request", StorageKind::Relay),
    ("relayed_outcome", StorageKind::Relay),
    ("relay_prepared", StorageKind::Relay),
    ("peer_outbox", StorageKind::Relay),
    ("backup_state", StorageKind::Backup),
    ("restore_people", StorageKind::Backup),
];

const ORDER: [StorageKind; 6] = [
    StorageKind::Profile,
    StorageKind::Chat,
    StorageKind::Apps,
    StorageKind::Relay,
    StorageKind::Backup,
    StorageKind::Cache,
];

impl PeerCore {
    /// what this peer's haruspex data takes in its selected stores; see the module docs.
    pub async fn storage_report(&self) -> Result<StorageReport, StorageReportError> {
        let ctx = &self.inner;
        ctx.ensure_hydrated().await?;
        let mut bytes = BTreeMap::<StorageKind, u64>::new();
        let mut tx = ctx.options.store.begin().await.map_err(PeerError::from)?;
        let social = tx.stored_bytes().await;
        tx.rollback().await;
        let social = social
            .map_err(PeerError::from)?
            .ok_or(StorageReportError::NotAvailable("social"))?;
        for (kind, sum) in social {
            if let Some((_, kind)) = SOCIAL_KINDS.iter().find(|(name, _)| *name == kind) {
                *bytes.entry(*kind).or_default() += sum;
            }
        }
        if let Some(devices) = &ctx.options.devices {
            *bytes.entry(StorageKind::Profile).or_default() += devices
                .ops
                .stored_bytes(&devices.identity)
                .await
                .map_err(PeerError::from)?;
        }
        if let Some(chat) = &ctx.options.chat {
            *bytes.entry(StorageKind::Chat).or_default() += chat
                .seal
                .stored_bytes()
                .await
                .map_err(|error| PeerError::Io(std::io::Error::other(error)))?
                .ok_or(StorageReportError::NotAvailable("seal"))?;
        }
        let (own, others) = {
            let state = ctx.state.lock().await;
            ctx.avatar_holdings(&state).await?
        };
        let store = &ctx.options.avatar_store;
        let held = |hash: String| async move {
            Ok::<_, PeerError>(store.get(&hash).await?.map_or(0, |data| data.len() as u64))
        };
        if let Some(own) = own {
            *bytes.entry(StorageKind::Profile).or_default() += held(own).await?;
        }
        for hash in others {
            *bytes.entry(StorageKind::Cache).or_default() += held(hash).await?;
        }
        let kinds: Vec<_> = ORDER
            .iter()
            .map(|kind| StorageKindUsage {
                kind: *kind,
                bytes: bytes.get(kind).copied().unwrap_or_default(),
            })
            .collect();
        Ok(StorageReport {
            total_bytes: kinds.iter().map(|usage| usage.bytes).sum(),
            kinds,
        })
    }
}

#[cfg(test)]
mod tests;
