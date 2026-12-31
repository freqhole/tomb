//! which recovery with a backup key stands (rule 4). backup keys are decided one at a time in
//! replay order of their first arm; each decision reads only ops outside the key's own recovery
//! lines, so nothing a line signs votes on its own recovery.

use std::collections::{HashMap, HashSet};

use super::super::ops::{
    BackupKeyEntry, BackupKeyStatus, DeviceOpKind, DeviceStatus, DeviceSuspensionReason,
};
use super::view::{concurrent, mark, saw, understood, view, Event, Past, Preview, Statuses};
use crate::identity::PeerKey;
use crate::social::UnixMillis;

type View<'a> = (Statuses<'a>, HashSet<usize>);
type Members<'e, 'a> = [&'e Event<'a>];

#[derive(Clone, Copy)]
pub(super) struct Entry<'a> {
    pub key: &'a PeerKey,
    pub status: BackupKeyStatus,
    added_by: &'a PeerKey,
    added_at: UnixMillis,
    recovered: Option<&'a PeerKey>,
}

impl Entry<'_> {
    pub fn to_wire(self) -> BackupKeyEntry {
        BackupKeyEntry {
            key: self.key.clone(),
            status: self.status,
            added_by: self.added_by.clone(),
            added_at: self.added_at,
            recovered: self.recovered.cloned(),
        }
    }
}

#[derive(Clone)]
struct Step<'a> {
    entry: Entry<'a>,
    winner: Option<usize>,
    /// the losing recoveries' event indexes and fresh keys.
    losers: Vec<(usize, &'a PeerKey)>,
}

/// the per-key decisions over a set of members, whose indexes `mask` holds.
#[derive(Clone)]
pub(super) struct Steps<'a> {
    mask: Past,
    steps: Vec<Step<'a>>,
    forced: Past,
    /// keys of recovery lines that don't stand; listed as suspended `unvouched_add`.
    pub dead: HashSet<&'a PeerKey>,
    /// members minus losing recoveries and ops by dead keys.
    pub counted: Past,
    /// the last key's view when it read every counted member: then it is the final view too.
    last: Option<View<'a>>,
}

impl<'a> Steps<'a> {
    pub fn entry(&self, key: &PeerKey) -> Option<&Entry<'a>> {
        self.steps
            .iter()
            .map(|step| &step.entry)
            .find(|entry| entry.key == key)
    }

    pub fn entries(&self) -> impl Iterator<Item = Entry<'a>> + '_ {
        self.steps.iter().map(|step| step.entry)
    }
}

pub(super) struct Decision<'a> {
    pub steps: Steps<'a>,
    pub statuses: Statuses<'a>,
    pub standing: HashSet<usize>,
}

fn introduces(kind: DeviceOpKind) -> bool {
    matches!(kind, DeviceOpKind::AddKey | DeviceOpKind::RecoverKey)
}

/// keys all of whose introductions in `pool` are signed by keys already in the set, from `start`.
fn closure<'a>(
    pool: &Members<'_, 'a>,
    start: impl IntoIterator<Item = &'a PeerKey>,
) -> HashSet<&'a PeerKey> {
    let mut keys: HashSet<_> = start.into_iter().collect();
    if keys.is_empty() {
        return keys;
    }
    // in pool (causal) order, so a chain usually closes in one pass.
    let mut signers = Vec::<(&PeerKey, Vec<&PeerKey>)>::new();
    let mut positions = HashMap::new();
    for event in pool {
        let statement = event.statement;
        if introduces(statement.kind) {
            let at = *positions.entry(&statement.key).or_insert_with(|| {
                signers.push((&statement.key, Vec::new()));
                signers.len() - 1
            });
            signers[at].1.push(&statement.by);
        }
    }
    let mut grew = true;
    while grew {
        grew = false;
        for (key, by) in &signers {
            if !keys.contains(key) && by.iter().all(|signer| keys.contains(signer)) {
                keys.insert(key);
                grew = true;
            }
        }
    }
    keys
}

fn recoveries_by<'p, 'e, 'a>(
    pool: &'p Members<'e, 'a>,
    backup: impl Fn(&PeerKey) -> bool + 'p,
) -> impl Iterator<Item = &'e Event<'a>> + 'p {
    pool.iter().copied().filter(move |event| {
        event.statement.kind == DeviceOpKind::RecoverKey && backup(&event.statement.by)
    })
}

/// the recoveries by `backup` and every op signed by a key of their lines.
fn line_ops(pool: &Members<'_, '_>, backup: impl Fn(&PeerKey) -> bool + Copy) -> Past {
    let keys = closure(
        pool,
        recoveries_by(pool, backup).map(|event| &event.statement.key),
    );
    let mut ops = [0; super::MAX_DEVICE_HISTORY / 64];
    for event in pool {
        let statement = event.statement;
        if keys.contains(&statement.by)
            || (statement.kind == DeviceOpKind::RecoverKey && backup(&statement.by))
        {
            mark(&mut ops, event.index);
        }
    }
    ops
}

fn lowest<'e, 'a>(events: impl Iterator<Item = &'e Event<'a>>) -> Option<&'e Event<'a>>
where
    'a: 'e,
{
    events.min_by_key(|event| event.id)
}

fn losers<'a>(recoveries: &[&Event<'a>], winner: Option<usize>) -> Vec<(usize, &'a PeerKey)> {
    recoveries
        .iter()
        .filter(|event| Some(event.index) != winner)
        .map(|event| {
            let statement = event.statement;
            (event.index, &statement.key)
        })
        .collect()
}

fn judge<'a>(
    root: &PeerKey,
    pool: &Members<'_, 'a>,
    arms: &Members<'_, 'a>,
    later: &HashSet<&PeerKey>,
    forced: &Past,
    preview: Preview<'_>,
) -> (Step<'a>, Option<View<'a>>) {
    use DeviceOpKind::*;

    let first = arms[0].statement;
    let key = &first.key;
    let own = line_ops(pool, |by| by == key);
    let others = line_ops(pool, |by| later.contains(by));
    let seen = view(
        root,
        pool.iter()
            .copied()
            .filter(|event| !saw(&own, event.index) && !saw(&others, event.index)),
        preview,
        forced,
    );
    let standing: Vec<_> = pool
        .iter()
        .copied()
        .filter(|event| seen.1.contains(&event.index))
        .collect();
    let arm_stands = arms.iter().any(|arm| seen.1.contains(&arm.index));
    let ends: Vec<_> = standing
        .iter()
        .filter(|event| {
            let statement = event.statement;
            (statement.kind == RemoveKey && &statement.key == key)
                || (statement.kind == AddBackupKey
                    && &statement.key != key
                    && !arms.iter().any(|arm| saw(&arm.past, event.index)))
        })
        .collect();
    let recoveries: Vec<_> = recoveries_by(pool, |by| by == key).collect();
    let winner = arm_stands
        .then(|| {
            lowest(recoveries.iter().copied().filter(|recovery| {
                !ends
                    .iter()
                    .copied()
                    .chain(
                        standing
                            .iter()
                            .filter(|event| event.statement.kind == IdentityRetired),
                    )
                    .any(|end| concurrent(end, recovery))
            }))
        })
        .flatten();
    let status = if winner.is_some() {
        BackupKeyStatus::Used
    } else if !arm_stands || !ends.is_empty() || !recoveries.is_empty() {
        BackupKeyStatus::Removed
    } else {
        BackupKeyStatus::Armed
    };
    let step = Step {
        entry: Entry {
            key,
            status,
            added_by: &first.by,
            added_at: first.at,
            recovered: winner.map(|event| {
                let statement = event.statement;
                &statement.key
            }),
        },
        winner: winner.map(|event| event.index),
        losers: losers(&recoveries, winner.map(|event| event.index)),
    };
    let whole = (own.iter().chain(&others).all(|word| *word == 0)).then_some(seen);
    (step, whole)
}

/// the new members when every one of them saw all of `prior`'s members. then nothing new is
/// concurrent with an old member, so old standing holds and an old step stays right unless
/// `reuse` says otherwise; this is the cache along the replay order that keeps rule 4 near one
/// view per op.
fn extension<'e, 'a>(
    prior: &Steps<'_>,
    members: &Members<'e, 'a>,
    mask: &Past,
) -> Option<Vec<&'e Event<'a>>> {
    if prior
        .mask
        .iter()
        .zip(mask)
        .any(|(old, new)| old & !new != 0)
    {
        return None;
    }
    let fresh: Vec<_> = members
        .iter()
        .copied()
        .filter(|event| !saw(&prior.mask, event.index))
        .collect();
    fresh
        .iter()
        .all(|event| {
            prior
                .mask
                .iter()
                .zip(&event.past)
                .all(|(old, past)| old & !past == 0)
        })
        .then_some(fresh)
}

fn reuse<'a>(old: &Step<'a>, fresh: &Members<'_, 'a>) -> Option<Step<'a>> {
    use DeviceOpKind::*;

    let key = old.entry.key;
    let recoveries: Vec<_> = recoveries_by(fresh, |by| by == key).collect();
    if old.entry.status != BackupKeyStatus::Armed {
        let touched = fresh
            .iter()
            .any(|event| event.statement.kind == AddBackupKey && &event.statement.key == key);
        return (!touched && recoveries.is_empty()).then(|| old.clone());
    }
    if fresh.iter().any(|event| {
        let statement = event.statement;
        matches!(statement.kind, IdentityRetired | AddBackupKey)
            || (statement.kind == RemoveKey && &statement.key == key)
    }) {
        return None;
    }
    let Some(winner) = lowest(recoveries.iter().copied()) else {
        return Some(old.clone());
    };
    let statement = winner.statement;
    Some(Step {
        entry: Entry {
            status: BackupKeyStatus::Used,
            recovered: Some(&statement.key),
            ..old.entry
        },
        winner: Some(winner.index),
        losers: losers(&recoveries, Some(winner.index)),
    })
}

/// decides every backup key; `prior` (an earlier `steps` result) lets unchanged keys skip their view.
pub(super) fn steps<'a>(
    root: &PeerKey,
    members: &Members<'_, 'a>,
    preview: Preview<'_>,
    prior: Option<&Steps<'a>>,
) -> Steps<'a> {
    use DeviceOpKind::*;

    let members: Vec<_> = members
        .iter()
        .copied()
        .filter(|event| understood(event.statement, preview))
        .collect();
    let mut mask = [0; super::MAX_DEVICE_HISTORY / 64];
    for event in &members {
        mark(&mut mask, event.index);
    }
    let fresh = prior.and_then(|prior| Some((prior, extension(prior, &members, &mask)?)));
    if let Some((prior, fresh)) = &fresh {
        if fresh.is_empty() {
            return (*prior).clone();
        }
        if prior.dead.is_empty()
            && !fresh.iter().any(|event| {
                matches!(
                    event.statement.kind,
                    AddBackupKey | RecoverKey | RemoveKey | IdentityRetired
                )
            })
        {
            return Steps {
                mask,
                steps: prior.steps.clone(),
                forced: prior.forced,
                dead: HashSet::new(),
                counted: mask,
                last: None,
            };
        }
    }
    let arms: Vec<_> = members
        .iter()
        .copied()
        .filter(|event| event.statement.kind == AddBackupKey)
        .collect();
    let mut order = Vec::<&PeerKey>::new();
    for arm in &arms {
        let statement = arm.statement;
        if !order.contains(&&statement.key) {
            order.push(&statement.key);
        }
    }
    let cached: HashMap<_, _> = fresh
        .iter()
        .flat_map(|(prior, _)| prior.steps.iter().map(|step| (step.entry.key, step)))
        .collect();
    let mut excluded = [0; super::MAX_DEVICE_HISTORY / 64];
    let mut forced = [0; super::MAX_DEVICE_HISTORY / 64];
    let mut dead = HashSet::new();
    let mut decided = Vec::new();
    let mut last = None;
    let mut pool = members.clone();
    for (index, key) in order.iter().enumerate() {
        let reused = cached
            .get(key)
            .zip(fresh.as_ref())
            .and_then(|(old, (_, fresh))| reuse(old, fresh));
        let step = reused.unwrap_or_else(|| {
            let own: Vec<_> = arms
                .iter()
                .copied()
                .filter(|arm| arm.statement.key == **key)
                .collect();
            let later: HashSet<_> = order[index + 1..].iter().copied().collect();
            let (step, whole) = judge(root, &pool, &own, &later, &forced, preview);
            if index == order.len() - 1 {
                last = whole;
            }
            step
        });
        if let Some(winner) = step.winner {
            mark(&mut forced, winner);
        }
        if !step.losers.is_empty() {
            let lost = closure(&pool, step.losers.iter().map(|(_, key)| *key));
            for event in &pool {
                if step.losers.iter().any(|(at, _)| *at == event.index)
                    || lost.contains(&event.statement.by)
                {
                    mark(&mut excluded, event.index);
                }
            }
            dead.extend(lost);
            pool.retain(|event| !saw(&excluded, event.index));
        }
        decided.push(step);
    }
    let mut counted = mask;
    for (word, out) in counted.iter_mut().zip(excluded) {
        *word &= !out;
    }
    Steps {
        mask,
        steps: decided,
        forced,
        dead,
        counted,
        last,
    }
}

pub(super) fn decide<'a>(
    root: &PeerKey,
    members: &Members<'_, 'a>,
    preview: Preview<'_>,
    prior: Option<&Steps<'a>>,
) -> Decision<'a> {
    let mut steps = steps(root, members, preview, prior);
    let (mut statuses, standing) = steps.last.take().unwrap_or_else(|| {
        view(
            root,
            members
                .iter()
                .copied()
                .filter(|event| saw(&steps.counted, event.index)),
            preview,
            &steps.forced,
        )
    });
    for key in &steps.dead {
        statuses.entry(key).or_insert((
            DeviceStatus::Suspended,
            Some(DeviceSuspensionReason::UnvouchedAdd),
        ));
    }
    Decision {
        steps,
        statuses,
        standing,
    }
}
