use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use super::ops::{
    BackupKeyStatus, DeviceEntry, DeviceOp, DeviceOpError, DeviceOpKind, DeviceOpStatement,
    DeviceSet, DeviceStatus, IdentityRef, OpRejection, RejectedDeviceOp,
};

mod backup;
mod proof;
mod view;

use backup::{decide, steps, Decision, Steps};
use view::{saw, understood, Event, Past, Preview};

pub const DEVICE_RULES: u16 = 1;
pub(super) const MAX_DEVICE_HISTORY: usize = 1024;
pub(super) use proof::inspect;

/// checks one op against the decision over its past; `past` holds the events of that decision.
fn validate(
    statement: &DeviceOpStatement,
    decision: &Decision<'_>,
    past: &[&Event<'_>],
) -> Result<(), OpRejection> {
    use DeviceOpKind::*;
    use DeviceStatus::*;
    use OpRejection::*;

    let Decision {
        steps,
        statuses,
        standing,
    } = decision;
    let status = |key| statuses.get(key).map(|(status, _)| *status);
    let counted = || {
        past.iter()
            .copied()
            .filter(|event| saw(&steps.counted, event.index))
    };
    let retired = || {
        counted()
            .any(|event| event.statement.kind == IdentityRetired && standing.contains(&event.index))
    };
    let known = |key| statuses.contains_key(key) || steps.entry(key).is_some();
    let (kind, key, by) = (statement.kind, &statement.key, &statement.by);
    if kind == Genesis {
        return Ok(());
    }
    if kind == RecoverKey {
        let arms: Vec<_> = counted()
            .filter(|event| event.statement.kind == AddBackupKey && &event.statement.key == by)
            .collect();
        let ended = counted().any(|event| {
            let target = &event.statement.key;
            match event.statement.kind {
                RemoveKey => target == by,
                AddBackupKey => target != by && !arms.iter().any(|arm| saw(&arm.past, event.index)),
                _ => false,
            }
        });
        if steps.entry(by).map(|entry| entry.status) != Some(BackupKeyStatus::Armed)
            || ended
            || retired()
        {
            return Err(SignerNotActive);
        }
        return if known(key) {
            Err(KeyAlreadyKnown)
        } else {
            Ok(())
        };
    }
    if status(by) != Some(Active) {
        return Err(SignerNotActive);
    }
    if !statement.understood() {
        return Ok(());
    }
    let target = status(key);
    match kind {
        AddBackupKey if retired() => Err(SignerNotActive),
        AddKey | AddBackupKey if known(key) => Err(KeyAlreadyKnown),
        RestoreKey if target != Some(Suspended) || steps.dead.contains(key) => Err(Malformed),
        RemoveKey => match steps.entry(key) {
            Some(entry) if entry.status == BackupKeyStatus::Armed => Ok(()),
            Some(_) => Err(Malformed),
            None if !matches!(target, Some(Active | Suspended)) => Err(Malformed),
            None if !statuses
                .iter()
                .any(|(&other, (status, _))| other != key && *status == Active) =>
            {
                Err(WouldLeaveNoDevices)
            }
            None => Ok(()),
        },
        _ => Ok(()),
    }
}

/// derives authority for the named identity, independent of delivery order.
pub fn derive_device_set(
    identity: &IdentityRef,
    ops: &[DeviceOp],
) -> Result<DeviceSet, DeviceOpError> {
    replay(identity, ops, None)
}

impl DeviceOp {
    pub(crate) fn succession_view(
        identity: &IdentityRef,
        ops: &[Self],
        id: &str,
        signers: &[IdentityRef],
    ) -> Result<DeviceSet, DeviceOpError> {
        replay(identity, ops, Some((id, signers)))
    }
}

fn replay(
    identity: &IdentityRef,
    ops: &[DeviceOp],
    preview: Preview<'_>,
) -> Result<DeviceSet, DeviceOpError> {
    if ops.iter().map(|op| &op.id).collect::<HashSet<_>>().len() > MAX_DEVICE_HISTORY {
        return Err(DeviceOpError::DeviceHistoryTooLong {
            identity: identity.clone(),
        });
    }
    let mut candidates = BTreeMap::<&str, (Option<&DeviceOpStatement>, Option<OpRejection>)>::new();
    for op in ops {
        if candidates
            .get(op.id.as_str())
            .is_some_and(|&(_, reason)| reason.is_none())
        {
            continue;
        }
        let next = inspect(op);
        let old = candidates.entry(op.id.as_str()).or_insert(next);
        if proof::rank(next.1) > proof::rank(old.1) {
            *old = next;
        }
    }
    let mut ready = BTreeSet::new();
    let mut following = HashMap::<&str, Vec<&str>>::new();
    let mut remaining = HashMap::new();
    let mut rejected = BTreeMap::new();
    let mut newer = HashMap::new();
    for (&id, &(statement, reason)) in &candidates {
        let deps = statement.map_or(&[][..], |op| op.deps.as_slice());
        if let Some(reason) = reason {
            rejected.insert(id, reason);
        } else if let Some(op) = statement {
            if &op.identity != identity {
                rejected.insert(id, OpRejection::WrongIdentity);
            } else if op.rules.is_some() && !(preview.is_some() && op.succession_anchor().is_some())
            {
                newer.insert(id, op);
            }
        }
        if deps
            .iter()
            .any(|dep| !candidates.contains_key(dep.as_str()))
        {
            rejected.entry(id).or_insert(OpRejection::UnknownDependency);
        }
        remaining.insert(id, deps.len());
        for dep in deps {
            following.entry(dep).or_default().push(id);
        }
        if deps.is_empty() && !newer.contains_key(id) {
            ready.insert(id);
        }
    }
    let mut hold: Vec<_> = newer.keys().copied().collect();
    let mut held: HashSet<_> = hold.iter().copied().collect();
    while let Some(id) = hold.pop() {
        hold.extend(
            following
                .get(id)
                .into_iter()
                .flatten()
                .copied()
                .filter(|child| held.insert(child)),
        );
    }
    let mut pasts = HashMap::<&str, (usize, Past)>::new();
    let mut closed = HashMap::<&str, Steps<'_>>::new();
    let mut valid = Vec::new();
    let mut heads = BTreeSet::new();
    while let Some(id) = ready.pop_first() {
        if held.contains(id) {
            continue;
        }
        remaining.remove(id);
        let mut past = [0; MAX_DEVICE_HISTORY / 64];
        let statement = candidates[id].0;
        for dep in statement.into_iter().flat_map(|op| &op.deps) {
            let (index, parent) = &pasts[dep.as_str()];
            past[index / 64] |= 1 << (index % 64);
            for (word, parent_word) in past.iter_mut().zip(parent) {
                *word |= parent_word;
            }
        }
        let index = pasts.len();
        pasts.insert(id, (index, past));
        if let Some(statement) = statement.filter(|_| !rejected.contains_key(id)) {
            let mut ancestors: Vec<_> = valid
                .iter()
                .filter(|event: &&Event<'_>| saw(&past, event.index))
                .collect();
            let prior = statement
                .deps
                .iter()
                .find_map(|dep| closed.get(dep.as_str()));
            let decision = decide(identity, &ancestors, preview, prior);
            let result = if preview.is_some()
                && ancestors
                    .iter()
                    .any(|event| matches!(event.statement.succession_anchor(), Some((_, Some(_)))))
            {
                Err(OpRejection::Malformed)
            } else {
                validate(statement, &decision, &ancestors)
            };
            match result {
                Ok(()) => {
                    let event = Event {
                        id,
                        index,
                        statement,
                        past,
                    };
                    ancestors.push(&event);
                    let next = steps(identity, &ancestors, preview, Some(&decision.steps));
                    closed.insert(id, next);
                    valid.push(event);
                    for dep in &statement.deps {
                        heads.remove(dep.as_str());
                    }
                    heads.insert(id);
                }
                Err(reason) => {
                    rejected.insert(id, reason);
                }
            }
        }
        for child in following.get(id).into_iter().flatten() {
            if let Some(count) = remaining.get_mut(child) {
                *count -= 1;
                if *count == 0 {
                    ready.insert(child);
                }
            }
        }
    }
    let all: Vec<_> = valid.iter().collect();
    let last = valid.last().and_then(|event| closed.get(event.id));
    let Decision {
        steps: decided,
        statuses,
        standing,
    } = decide(identity, &all, preview, last);
    let mut backup: Vec<_> = decided.entries().map(|entry| entry.to_wire()).collect();
    backup.sort_by_cached_key(|entry| entry.key.canonical_text().unwrap_or_default());
    if let Some(rules) = newer
        .values()
        .filter(|op| {
            matches!(
                statuses.get(&op.by),
                Some((DeviceStatus::Active | DeviceStatus::Suspended, _))
            )
        })
        .filter_map(|op| op.rules)
        .max()
    {
        return Err(DeviceOpError::DeviceRulesTooNew {
            identity: identity.clone(),
            rules,
        });
    }
    for id in remaining.into_keys() {
        rejected.entry(id).or_insert(if newer.contains_key(id) {
            OpRejection::Malformed
        } else {
            OpRejection::UnknownDependency
        });
    }
    let mut devices = Vec::<DeviceEntry>::new();
    let mut positions = HashMap::new();
    let mut degraded = BTreeSet::new();
    let mut retired = false;
    for event in valid
        .iter()
        .filter(|event| understood(event.statement, preview))
    {
        let DeviceOpStatement {
            kind, key, by, at, ..
        } = event.statement;
        let stands = standing.contains(&event.index);
        if !stands {
            degraded.insert(event.id);
        }
        match kind {
            DeviceOpKind::IdentityRetired if stands => retired = true,
            DeviceOpKind::Genesis | DeviceOpKind::AddKey | DeviceOpKind::RecoverKey
                if !positions.contains_key(key) =>
            {
                positions.insert(key, devices.len());
                let (status, reason) = statuses[key];
                devices.push(DeviceEntry {
                    key: key.clone(),
                    status,
                    added_by: (*kind != DeviceOpKind::Genesis).then(|| by.clone()),
                    added_at: *at,
                    removed_by: None,
                    removed_at: None,
                    conflict: status == DeviceStatus::Suspended,
                    reason,
                });
            }
            DeviceOpKind::RemoveKey if stands => {
                if let Some(device) = positions.get(key).map(|&index| &mut devices[index]) {
                    if device.status == DeviceStatus::Removed && device.removed_by.is_none() {
                        device.removed_by = Some(by.clone());
                        device.removed_at = Some(*at);
                    }
                }
            }
            _ => {}
        }
    }
    Ok(DeviceSet {
        identity: identity.clone(),
        rules: DEVICE_RULES,
        retired,
        devices,
        backup,
        heads: heads.into_iter().map(str::to_owned).collect(),
        rejected: rejected
            .into_iter()
            .map(|(id, reason)| RejectedDeviceOp {
                id: id.into(),
                reason,
            })
            .collect(),
        degraded: degraded.into_iter().map(str::to_owned).collect(),
    })
}
