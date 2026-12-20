//! checked knock administration for account knocks: contracts and errors.
//!
//! the knock record, dedup rule and decision log are `KnockStore`. these are
//! the operations an application's admin surface needs on top: submit with
//! input checks, list with what is known about the requesting device, and
//! accept or reject in one transaction with the account and device changes.

use async_trait::async_trait;
use thiserror::Error;
use uuid::Uuid;

use super::{KnockRecord, KnockStatus};
use crate::account::{Account, AccountManagementError};
use crate::acl::Role;
use crate::device::DeviceManagementError;
use crate::error::StoreError;

/// the longest message a knock may carry, in characters.
pub const MAX_KNOCK_MESSAGE_CHARS: usize = 512;

/// a knock with what the device registry knows about its node id.
#[derive(Debug, Clone, PartialEq)]
pub struct KnockWithPeer {
    pub record: KnockRecord,
    /// the node belongs to a removed device or a deleted account, so
    /// accepting needs the admin to restore that first.
    pub from_deleted_peer: bool,
    /// the deleted account's username, when `from_deleted_peer`.
    pub deleted_account_username: Option<String>,
}

/// how an admin accepts an account knock.
#[derive(Debug, Clone)]
pub struct AcceptKnock {
    /// link the node to this existing account instead of creating one.
    pub link_account: Option<Uuid>,
    /// username for a created account; the knock's requested name by default.
    pub username: Option<String>,
    /// role for a created account; never `Root`.
    pub role: Role,
}

#[derive(Debug, Clone)]
pub struct AcceptedKnock {
    pub record: KnockRecord,
    pub account: Account,
    pub created_account: bool,
}

/// why a checked knock operation was refused. `error_type` is a stable
/// snake_case code and `message_key` names the Fluent message for a person.
#[derive(Debug, Error)]
pub enum KnockManagementError {
    #[error("the message is too long")]
    MessageTooLong,
    #[error("a username is required")]
    UsernameRequired,
    #[error("knock not found")]
    NotFound,
    #[error("knock already processed")]
    AlreadyProcessed,
    /// the node is linked to a removed device or deleted account.
    #[error("this node belongs to a deleted account")]
    DeletedPeer { username: String },
    #[error(transparent)]
    Account(#[from] AccountManagementError),
    #[error(transparent)]
    Device(#[from] DeviceManagementError),
    #[error(transparent)]
    Store(#[from] StoreError),
}

impl KnockManagementError {
    pub fn error_type(&self) -> &'static str {
        match self {
            Self::MessageTooLong => "knock_message_too_long",
            Self::UsernameRequired => "knock_username_required",
            Self::NotFound => "knock_not_found",
            Self::AlreadyProcessed => "knock_already_processed",
            Self::DeletedPeer { .. } => "knock_from_deleted_peer",
            Self::Account(error) => error.error_type(),
            Self::Device(error) => error.error_type(),
            Self::Store(crate::error::StoreError::KnockDecisionUnavailable) => {
                "knock_decision_unavailable"
            }
            Self::Store(_) => "knock_store_failed",
        }
    }

    pub fn message_key(&self) -> &'static str {
        match self {
            Self::MessageTooLong => "error-knock-message-too-long",
            Self::UsernameRequired => "error-knock-username-required",
            Self::NotFound => "error-knock-not-found",
            Self::AlreadyProcessed => "error-knock-already-processed",
            Self::DeletedPeer { .. } => "error-knock-deleted-peer",
            Self::Account(error) => error.message_key(),
            Self::Device(error) => error.message_key(),
            Self::Store(crate::error::StoreError::KnockDecisionUnavailable) => {
                "error-knock-decision-unavailable"
            }
            Self::Store(_) => "error-knock-store-failed",
        }
    }
}

/// knock administration. callers authorize the admin; `admin` only labels who
/// decided.
#[async_trait]
pub trait ManagedKnockStore: Send + Sync {
    /// record an account knock from `node_id`. a node that has ever knocked
    /// gets its existing knock back, whatever its status; the flag says whether
    /// this call created one.
    async fn submit(
        &self,
        node_id: &str,
        username: &str,
        message: &str,
        now: i64,
    ) -> Result<(KnockRecord, bool), KnockManagementError>;
    /// record an account knock with the app-owned retry interval.
    async fn submit_with_retry(
        &self,
        node_id: &str,
        username: &str,
        message: &str,
        now: i64,
        retry_after_seconds: i64,
    ) -> Result<(KnockRecord, bool), KnockManagementError>;
    /// the status of the knock a node made, if it ever did.
    async fn status_for_node(
        &self,
        node_id: &str,
    ) -> Result<Option<KnockStatus>, KnockManagementError>;
    /// pending knocks, or every knock, newest first.
    async fn list(&self, include_all: bool) -> Result<Vec<KnockWithPeer>, KnockManagementError>;
    /// accept a pending knock: create or link the account, link the node's
    /// device and record the decision, all in one transaction. a node tied to
    /// a removed device or deleted account is refused until an admin restores
    /// it, and a node an active account already holds is not stolen.
    async fn accept(
        &self,
        knock_id: Uuid,
        request: &AcceptKnock,
        admin: &str,
        now: i64,
    ) -> Result<AcceptedKnock, KnockManagementError>;
    async fn reject(
        &self,
        knock_id: Uuid,
        admin: &str,
        now: i64,
    ) -> Result<KnockRecord, KnockManagementError>;
    /// reject every pending knock in one transaction; returns how many.
    async fn reject_all(&self, admin: &str, now: i64) -> Result<u64, KnockManagementError>;
    /// delete a knock, which lets its node knock again.
    async fn delete(&self, knock_id: Uuid) -> Result<(), KnockManagementError>;
}
