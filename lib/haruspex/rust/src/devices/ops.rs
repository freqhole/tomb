use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;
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
    /// sets an active device's label. noncritical: older rules keep it with no effect.
    #[serde(rename = "rename_key")]
    RenameKey,
    /// a kind from newer rules; the statement keeps its name so the signed bytes round-trip.
    #[serde(skip)]
    Unknown,
}

impl DeviceOpKind {
    const KNOWN: [(&str, Self); 6] = [
        ("genesis", Self::Genesis),
        ("add_key", Self::AddKey),
        ("remove_key", Self::RemoveKey),
        ("restore_key", Self::RestoreKey),
        ("identity_retired", Self::IdentityRetired),
        ("rename_key", Self::RenameKey),
    ];
}

const MAX_DEVICE_OP_EXTENSION_BYTES: usize = 4096;
const SIGNED_FIELDS: [&str; 9] = [
    "domain", "identity", "kind", "key", "by", "deps", "at", "label", "rules",
];

/// an unknown kind or field is critical only with `rules`; without it the op is kept and has no effect.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(from = "StatementFields", into = "StatementFields")]
#[non_exhaustive]
pub struct DeviceOpStatement {
    pub identity: IdentityRef,
    pub kind: DeviceOpKind,
    pub key: PeerKey,
    pub by: PeerKey,
    pub deps: Vec<String>,
    pub at: UnixMillis,
    pub label: Option<String>,
    pub rules: Option<u16>,
    /// the kind's name when `kind` is [`DeviceOpKind::Unknown`].
    pub(crate) unknown_kind: Option<String>,
    /// signed fields these rules do not name.
    pub(crate) extensions: BTreeMap<String, Value>,
}

#[derive(Serialize, Deserialize)]
struct StatementFields {
    identity: IdentityRef,
    kind: String,
    key: PeerKey,
    by: PeerKey,
    deps: Vec<String>,
    at: UnixMillis,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    rules: Option<u16>,
    #[serde(flatten)]
    extensions: BTreeMap<String, Value>,
}

impl From<StatementFields> for DeviceOpStatement {
    fn from(fields: StatementFields) -> Self {
        let known = DeviceOpKind::KNOWN
            .iter()
            .find(|(name, _)| *name == fields.kind);
        Self {
            identity: fields.identity,
            kind: known.map_or(DeviceOpKind::Unknown, |(_, kind)| *kind),
            unknown_kind: known.is_none().then_some(fields.kind),
            key: fields.key,
            by: fields.by,
            deps: fields.deps,
            at: fields.at,
            label: fields.label,
            rules: fields.rules,
            extensions: fields.extensions,
        }
    }
}

impl From<DeviceOpStatement> for StatementFields {
    fn from(statement: DeviceOpStatement) -> Self {
        let kind = DeviceOpKind::KNOWN
            .iter()
            .find(|(_, kind)| *kind == statement.kind)
            .map(|(name, _)| (*name).to_owned());
        Self {
            identity: statement.identity,
            kind: kind.or(statement.unknown_kind).unwrap_or_default(),
            key: statement.key,
            by: statement.by,
            deps: statement.deps,
            at: statement.at,
            label: statement.label,
            rules: statement.rules,
            extensions: statement.extensions,
        }
    }
}

impl DeviceOpStatement {
    /// recognize anchors only for the format verifier; live replay treats them as unknown.
    pub(crate) fn succession_anchor(&self) -> Option<(&str, Option<&str>)> {
        let kind = self.unknown_kind.as_deref()?;
        if !matches!(kind, "succeeded_by" | "absorbs") {
            return None;
        }
        if self.label.is_some() {
            return None;
        }
        let id = self.extensions.get("succession")?.as_str()?;
        if id.len() != 64
            || !id
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return None;
        }
        match kind {
            "succeeded_by"
                if self.rules == Some(2)
                    && self.key == self.identity
                    && self.extensions.len() == 2 =>
            {
                let text = self.extensions.get("target")?.as_str()?;
                let target = PeerKey::parse(text).ok()?;
                (self.identity != target && target.canonical_text().as_deref() == Ok(text))
                    .then_some((id, Some(text)))
            }
            "absorbs"
                if self.rules.is_none()
                    && self.key != self.identity
                    && self.extensions.len() == 1 =>
            {
                Some((id, None))
            }
            _ => None,
        }
    }

    /// false when a newer kind or field is present: the op is kept but never stands.
    pub(crate) fn understood(&self) -> bool {
        self.kind != DeviceOpKind::Unknown && self.extensions.is_empty()
    }

    pub(crate) fn valid(&self) -> bool {
        let unknown_name = self.unknown_kind.as_ref().is_some_and(|name| {
            (1..=64).contains(&name.len())
                && name
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
        });
        if self.rules.is_some_and(|rules| !(2..=1000).contains(&rules))
            || (self.kind == DeviceOpKind::Unknown) != unknown_name
            || self.label.as_ref().is_some_and(|label| {
                !matches!(
                    self.kind,
                    DeviceOpKind::AddKey | DeviceOpKind::RenameKey | DeviceOpKind::Unknown
                ) || label.chars().count() > 64
            })
            || self
                .extensions
                .keys()
                .any(|name| SIGNED_FIELDS.contains(&name.as_str()))
            || (!self.extensions.is_empty()
                && !serde_json::to_value(&self.extensions)
                    .and_then(|value| crate::record::canonical_json(&value))
                    .is_ok_and(|text| text.len() <= MAX_DEVICE_OP_EXTENSION_BYTES))
        {
            return false;
        }
        match self.kind {
            DeviceOpKind::Genesis => {
                self.identity == self.key
                    && self.key == self.by
                    && self.deps.is_empty()
                    && self.extensions.is_empty()
            }
            DeviceOpKind::AddKey
            | DeviceOpKind::RemoveKey
            | DeviceOpKind::RestoreKey
            | DeviceOpKind::Unknown => !self.deps.is_empty(),
            DeviceOpKind::IdentityRetired => self.key == self.identity && !self.deps.is_empty(),
            DeviceOpKind::RenameKey => {
                !self.deps.is_empty() && self.label.as_ref().is_some_and(|label| !label.is_empty())
            }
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
