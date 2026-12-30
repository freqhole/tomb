use std::collections::{HashMap, HashSet};

use super::super::ops::{DeviceOpKind, DeviceOpStatement, DeviceStatus, DeviceSuspensionReason};
use super::MAX_DEVICE_HISTORY;
use crate::identity::PeerKey;

pub(super) type Past = [u64; MAX_DEVICE_HISTORY / 64];

pub(super) struct Event<'a> {
    pub id: &'a str,
    pub index: usize,
    pub statement: &'a DeviceOpStatement,
    pub past: Past,
}

pub(super) fn saw(past: &Past, index: usize) -> bool {
    past[index / 64] & (1 << (index % 64)) != 0
}

fn concurrent(a: &Event<'_>, b: &Event<'_>) -> bool {
    a.index != b.index && !saw(&a.past, b.index) && !saw(&b.past, a.index)
}

pub(super) type Statuses<'a> = HashMap<&'a PeerKey, (DeviceStatus, Option<DeviceSuspensionReason>)>;
pub(super) type Preview<'a> = Option<(&'a str, &'a [PeerKey])>;

pub(super) fn understood(statement: &DeviceOpStatement, preview: Preview<'_>) -> bool {
    statement.understood() || preview.is_some() && statement.succession_anchor().is_some()
}

/// members are valid events in causal order; standing must be recomputed for each view.
pub(super) fn view<'a>(
    root: &PeerKey,
    members: impl Iterator<Item = &'a Event<'a>> + Clone,
    preview: Preview<'_>,
) -> (Statuses<'a>, HashSet<usize>) {
    use DeviceOpKind::*;
    use DeviceStatus::*;
    use DeviceSuspensionReason::*;

    let members = members.filter(|event| understood(event.statement, preview));
    let mut adds = HashMap::<_, Vec<_>>::new();
    let mut removals = HashMap::<_, Vec<_>>::new();
    for event in members.clone() {
        match event.statement.kind {
            Genesis | AddKey => adds.entry(&event.statement.key).or_default().push(event),
            RemoveKey => removals
                .entry(&event.statement.key)
                .or_default()
                .push(event),
            RestoreKey | IdentityRetired | RenameKey | Unknown => {}
        }
    }
    let mut vouchers = HashMap::<_, Vec<&Event<'_>>>::new();
    let mut standing = HashSet::new();
    for event in members {
        let DeviceOpStatement { kind, by, key, .. } = event.statement;
        if by != root
            && !vouchers
                .get(by)
                .is_some_and(|ops| ops.iter().any(|q| saw(&event.past, q.index)))
        {
            continue;
        }
        let removed = |signer: &PeerKey| {
            removals
                .get(signer)
                .is_some_and(|hits| hits.iter().any(|r| concurrent(r, event)))
        };
        if (!(*kind == RemoveKey && by == key) && removed(by))
            || preview.is_some_and(|(id, signers)| {
                matches!(event.statement.succession_anchor(), Some((found, Some(_))) if found == id)
                    && signers.iter().any(removed)
            })
        {
            continue;
        }
        standing.insert(event.index);
        if matches!(kind, AddKey | RestoreKey) {
            vouchers.entry(key).or_default().push(event);
        }
    }

    let mut statuses = HashMap::new();
    let mut effective = Vec::new();
    for (key, introductions) in adds {
        let hits = removals.get(key).map_or(&[][..], Vec::as_slice);
        let before = effective.len();
        effective.extend(hits.iter().copied().filter(|r| standing.contains(&r.index)));
        if effective.len() > before {
            statuses.insert(key, (Removed, None));
            continue;
        }
        let unvouched = key != root && !introductions.iter().any(|a| standing.contains(&a.index));
        let mut causes = hits.to_vec();
        if unvouched {
            for a in introductions {
                causes.push(a);
                causes.extend(
                    removals
                        .get(&a.statement.by)
                        .into_iter()
                        .flatten()
                        .copied()
                        .filter(|r| concurrent(r, a)),
                );
            }
        }
        let resolved = causes.is_empty()
            || vouchers.get(key).is_some_and(|ops| {
                ops.iter().any(|q| {
                    q.statement.kind == RestoreKey && causes.iter().all(|c| saw(&q.past, c.index))
                })
            });
        let status = if resolved {
            (Active, None)
        } else {
            (
                Suspended,
                Some(if unvouched && hits.is_empty() {
                    UnvouchedAdd
                } else {
                    Dispute
                }),
            )
        };
        statuses.insert(key, status);
    }
    if statuses.values().all(|(status, _)| *status == Removed) {
        for r in &effective {
            if !effective.iter().any(|q| saw(&q.past, r.index)) {
                statuses.insert(&r.statement.key, (Suspended, Some(Dispute)));
            }
        }
    }
    (statuses, standing)
}
