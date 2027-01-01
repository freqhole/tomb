//! shared error type for every store trait in this crate.

use thiserror::Error;

#[derive(Debug, Error)]
pub enum StoreError {
    #[error("not found")]
    NotFound,
    #[error("conflict: {0}")]
    Conflict(String),
    #[error("record {record_id} has version {found}; this build supports up to {supported}")]
    UnsupportedVersion {
        record_id: String,
        found: u32,
        supported: u32,
    },
    #[error("knock decision is held or unavailable")]
    KnockDecisionUnavailable,
    #[error("deleted knock ids cannot be reused")]
    DeletedKnockId,
    #[error("database error: {0}")]
    Database(#[from] sqlx::Error),
    #[error("serialization error: {0}")]
    Serde(#[from] serde_json::Error),
}
