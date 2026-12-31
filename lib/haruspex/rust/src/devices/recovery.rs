//! what a peer says back to a recovery it refuses, and what the recovered device shows after
//! (docs/haruspex-backup-file-spec.md, recovering steps 5 and 6).

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use zod_gen_derive::ZodSchema;

use super::{
    derive_device_set, proves_op, BackupKeyStatus, DeviceOp, DeviceOpKind, DeviceSet, DeviceStatus,
    IdentityRef,
};
use crate::identity::PeerKey;

/// the recovered device's line: no one has agreed yet, or a refusal made this code unusable.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
pub(crate) enum RecoveryStatus {
    #[serde(rename = "waiting")]
    Waiting,
    #[serde(rename = "already_used")]
    AlreadyUsed,
    #[serde(rename = "no_longer_works")]
    NoLongerWorks,
}

/// `op` after the ops of `history` it depends on, in history order.
pub(crate) fn dependency_closure<'a>(
    history: &'a [DeviceOp],
    op: &'a DeviceOp,
) -> Vec<&'a DeviceOp> {
    let by_id: HashMap<_, _> = history.iter().map(|op| (op.id.as_str(), op)).collect();
    let mut seen = HashSet::new();
    let mut pending = vec![op];
    while let Some(next) = pending.pop() {
        if seen.insert(next.id.as_str()) {
            pending.extend(
                next.statement
                    .deps
                    .iter()
                    .filter_map(|id| by_id.get(id.as_str()).copied()),
            );
        }
    }
    history
        .iter()
        .filter(|held| held.id != op.id && seen.contains(held.id.as_str()))
        .chain([op])
        .collect()
}

/// the held ops that defeat the carried recovery (its last op) and their closure, minus what was
/// carried; empty when the recovery stands, isn't proved or its backup key was never armed here.
pub(crate) fn refusal_reply(
    identity: &IdentityRef,
    held: &[DeviceOp],
    carried: &[DeviceOp],
) -> Vec<DeviceOp> {
    let Some(recovery) = carried
        .last()
        .filter(|op| op.statement.kind == DeviceOpKind::RecoverKey)
    else {
        return Vec::new();
    };
    let backup = &recovery.statement.by;
    let armed = |op: &DeviceOp| {
        op.statement.kind == DeviceOpKind::AddBackupKey && &op.statement.key == backup
    };
    let mut all = held.to_vec();
    all.extend(
        carried
            .iter()
            .filter(|op| !held.iter().any(|held| held.id == op.id))
            .cloned(),
    );
    let stands = derive_device_set(identity, &all).is_ok_and(|set| {
        set.devices.iter().any(|entry| {
            entry.key == recovery.statement.key && entry.status == DeviceStatus::Active
        })
    });
    if stands || !held.iter().any(armed) || !carried.iter().all(|op| proves_op(identity, op)) {
        return Vec::new();
    }
    let before: HashSet<_> = held
        .iter()
        .filter(|op| armed(op))
        .flat_map(|op| dependency_closure(held, op))
        .map(|op| op.id.as_str())
        .collect();
    let defeating = held.iter().filter(|op| {
        let statement = &op.statement;
        match statement.kind {
            DeviceOpKind::RemoveKey => &statement.key == backup,
            DeviceOpKind::AddBackupKey => {
                &statement.key != backup && !before.contains(op.id.as_str())
            }
            DeviceOpKind::RecoverKey => &statement.by == backup && op.id != recovery.id,
            DeviceOpKind::IdentityRetired => true,
            _ => false,
        }
    });
    let needed: HashSet<_> = defeating
        .flat_map(|op| dependency_closure(held, op))
        .map(|op| op.id.as_str())
        .collect();
    held.iter()
        .filter(|op| {
            needed.contains(op.id.as_str()) && !carried.iter().any(|sent| sent.id == op.id)
        })
        .cloned()
        .collect()
}

/// the line for `current` after its recovery; `agreed` is `None` when there is no witness to ask.
pub(crate) fn recovery_status(
    set: &DeviceSet,
    ops: &[DeviceOp],
    current: &PeerKey,
    agreed: Option<bool>,
) -> Option<RecoveryStatus> {
    let recovery = ops
        .iter()
        .find(|op| op.statement.kind == DeviceOpKind::RecoverKey && &op.statement.key == current)?;
    let active = !set.retired
        && set
            .devices
            .iter()
            .any(|entry| &entry.key == current && entry.status == DeviceStatus::Active);
    if active {
        return (agreed == Some(false)).then_some(RecoveryStatus::Waiting);
    }
    let entry = set
        .backup
        .iter()
        .find(|entry| entry.key == recovery.statement.by)?;
    match entry.status {
        BackupKeyStatus::Used if entry.recovered.as_ref() != Some(current) => {
            Some(RecoveryStatus::AlreadyUsed)
        }
        BackupKeyStatus::Removed => Some(RecoveryStatus::NoLongerWorks),
        _ => None,
    }
}
