use serde::{Deserialize, Serialize};
use thiserror::Error;
use zod_gen_derive::ZodSchema;

use crate::identity::{PeerKey, Signature};
use crate::social::UnixMillis;

/// the first device's peer key, even after that device is removed.
pub type IdentityRef = PeerKey;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[non_exhaustive]
pub enum DeviceOpKind {
    #[serde(rename = "genesis")]
    Genesis,
    #[serde(rename = "add_key")]
    AddKey,
    #[serde(rename = "remove_key")]
    RemoveKey,
    #[serde(rename = "restore_key")]
    RestoreKey,
    #[serde(rename = "identity_retired")]
    IdentityRetired,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[non_exhaustive]
pub struct DeviceOpStatement {
    pub identity: IdentityRef,
    pub kind: DeviceOpKind,
    pub key: PeerKey,
    pub by: PeerKey,
    pub deps: Vec<String>,
    pub at: UnixMillis,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rules: Option<u16>,
}

impl DeviceOpStatement {
    pub(crate) fn valid(&self) -> bool {
        if self.rules.is_some_and(|rules| !(2..=1000).contains(&rules))
            || self.label.as_ref().is_some_and(|label| {
                self.kind != DeviceOpKind::AddKey || label.chars().count() > 64
            })
        {
            return false;
        }
        match self.kind {
            DeviceOpKind::Genesis => {
                self.identity == self.key && self.key == self.by && self.deps.is_empty()
            }
            DeviceOpKind::AddKey | DeviceOpKind::RemoveKey | DeviceOpKind::RestoreKey => {
                !self.deps.is_empty()
            }
            DeviceOpKind::IdentityRetired => self.key == self.identity && !self.deps.is_empty(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[non_exhaustive]
pub struct DeviceOp {
    pub id: String,
    pub statement: DeviceOpStatement,
    pub signature: Signature,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub accepted: Option<Signature>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[non_exhaustive]
pub enum DeviceStatus {
    #[serde(rename = "active")]
    Active,
    #[serde(rename = "suspended")]
    Suspended,
    #[serde(rename = "removed")]
    Removed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[non_exhaustive]
pub enum DeviceSuspensionReason {
    #[serde(rename = "dispute")]
    Dispute,
    #[serde(rename = "unvouched_add")]
    UnvouchedAdd,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[non_exhaustive]
pub struct DeviceEntry {
    pub key: PeerKey,
    pub status: DeviceStatus,
    pub label: Option<String>,
    #[serde(rename = "addedBy")]
    pub added_by: Option<PeerKey>,
    #[serde(rename = "addedAt")]
    pub added_at: UnixMillis,
    #[serde(rename = "removedBy")]
    pub removed_by: Option<PeerKey>,
    #[serde(rename = "removedAt")]
    pub removed_at: Option<UnixMillis>,
    #[serde(default)]
    pub conflict: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<DeviceSuspensionReason>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[non_exhaustive]
pub enum OpRejection {
    #[serde(rename = "bad_signature")]
    BadSignature,
    #[serde(rename = "bad_acceptance")]
    BadAcceptance,
    #[serde(rename = "unknown_dependency")]
    UnknownDependency,
    #[serde(rename = "signer_not_active")]
    SignerNotActive,
    #[serde(rename = "wrong_identity")]
    WrongIdentity,
    #[serde(rename = "key_already_known")]
    KeyAlreadyKnown,
    #[serde(rename = "would_leave_no_devices")]
    WouldLeaveNoDevices,
    #[serde(rename = "malformed")]
    Malformed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[non_exhaustive]
pub struct RejectedDeviceOp {
    pub id: String,
    pub reason: OpRejection,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[non_exhaustive]
pub struct DeviceSet {
    pub identity: IdentityRef,
    pub rules: u16,
    pub retired: bool,
    pub devices: Vec<DeviceEntry>,
    pub heads: Vec<String>,
    pub rejected: Vec<RejectedDeviceOp>,
    pub degraded: Vec<String>,
}

#[derive(Debug, Error)]
#[non_exhaustive]
pub enum DeviceOpError {
    #[error("invalid {0:?} device operation statement")]
    Malformed(DeviceOpKind),
    #[error("cannot encode device operation statement: {0}")]
    Encoding(#[from] serde_json::Error),
    #[error("identity {identity:?} uses newer device rules {rules}")]
    DeviceRulesTooNew { identity: IdentityRef, rules: u16 },
    #[error("device history for {identity:?} exceeds 1024 operations")]
    DeviceHistoryTooLong { identity: IdentityRef },
}
