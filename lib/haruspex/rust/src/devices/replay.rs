use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use super::ops::{
    DeviceEntry, DeviceOp, DeviceOpError, DeviceOpKind, DeviceOpStatement, DeviceSet, DeviceStatus,
    IdentityRef, OpRejection, RejectedDeviceOp,
};
use super::statement::{device_op_id, device_op_statement_bytes};
use crate::identity::{verify_signature, PeerKey};

#[derive(Default)]
enum Candidate<'a> {
    #[default]
    Malformed,
    Signed(&'a DeviceOpStatement, Result<(), OpRejection>),
}

impl<'a> Candidate<'a> {
    fn inspect(op: &'a DeviceOp) -> Self {
        let statement = &op.statement;
        if !statement.valid() || (statement.kind != DeviceOpKind::AddKey && op.accepted.is_some()) {
            return Self::Malformed;
        }
        let Ok(bytes) = device_op_statement_bytes(statement) else {
            return Self::Malformed;
        };
        if device_op_id(&bytes) != op.id {
            return Self::Malformed;
        }
        let proof = if !verify_signature(&statement.by, &bytes, &op.signature) {
            Err(OpRejection::BadSignature)
        } else if statement.kind == DeviceOpKind::AddKey
            && !op
                .accepted
                .as_ref()
                .is_some_and(|accepted| verify_signature(&statement.key, &bytes, accepted))
        {
            Err(OpRejection::BadAcceptance)
        } else {
            Ok(())
        };
        Self::Signed(statement, proof)
    }

    // the id binds the statement, not its witnesses. prefer a complete proof over any duplicate.
    fn rank(&self) -> u8 {
        match self {
            Self::Signed(_, Ok(())) => 3,
            Self::Signed(_, Err(OpRejection::BadAcceptance)) => 2,
            Self::Signed(_, Err(_)) => 1,
            Self::Malformed => 0,
        }
    }

    fn deps(&self) -> impl Iterator<Item = &'a str> + '_ {
        let deps = match self {
            Self::Signed(statement, _) => statement.deps.as_slice(),
            Self::Malformed => &[],
        };
        deps.iter().map(String::as_str)
    }
}

#[derive(Default)]
struct State<'a> {
    entries: Vec<DeviceEntry>,
    index: HashMap<&'a PeerKey, usize>,
    active: usize,
}

impl<'a> State<'a> {
    fn apply(
        &mut self,
        statement: &'a DeviceOpStatement,
        proof: Result<(), OpRejection>,
        probe: bool,
    ) -> Result<(), OpRejection> {
        let DeviceOpStatement {
            kind,
            key,
            by,
            at,
            label,
            ..
        } = statement;
        if *kind != DeviceOpKind::Genesis
            && !self
                .index
                .get(by)
                .is_some_and(|&index| self.entries[index].status == DeviceStatus::Active)
        {
            return Err(OpRejection::SignerNotActive);
        }
        proof?;
        match kind {
            DeviceOpKind::Genesis | DeviceOpKind::AddKey => {
                if self.index.contains_key(key) {
                    return Err(OpRejection::KeyAlreadyKnown);
                }
                self.index.insert(key, self.entries.len());
                self.entries.push(DeviceEntry {
                    key: key.clone(),
                    status: DeviceStatus::Active,
                    label: label.clone(),
                    added_by: (*kind == DeviceOpKind::AddKey).then(|| by.clone()),
                    added_at: *at,
                    removed_by: None,
                    removed_at: None,
                });
                self.active += 1;
            }
            DeviceOpKind::RemoveKey => {
                let entry = self
                    .index
                    .get(key)
                    .map(|&index| &mut self.entries[index])
                    .filter(|entry| entry.status == DeviceStatus::Active)
                    .ok_or(OpRejection::Malformed)?;
                if self.active == 1 {
                    return Err(OpRejection::WouldLeaveNoDevices);
                }
                if !probe {
                    entry.status = DeviceStatus::Removed;
                    entry.removed_by = Some(by.clone());
                    entry.removed_at = Some(*at);
                    self.active -= 1;
                }
            }
        }
        Ok(())
    }
}

/// derives a set from all known operations. with no genesis, the identity is only a claim.
pub fn derive_device_set<'a>(ops: &'a [DeviceOp]) -> Result<DeviceSet, DeviceOpError> {
    let mut candidates: BTreeMap<&'a str, Candidate<'a>> = BTreeMap::new();
    for op in ops {
        let next = Candidate::inspect(op);
        let previous = candidates.entry(&op.id).or_default();
        if next.rank() > previous.rank() {
            *previous = next;
        }
    }
    let genesis = candidates
        .iter()
        .find_map(|(&id, candidate)| match candidate {
            Candidate::Signed(statement, Ok(())) if statement.kind == DeviceOpKind::Genesis => {
                Some((id, &statement.identity))
            }
            _ => None,
        });
    let identity: &IdentityRef = genesis
        .map(|(_, identity)| identity)
        .or_else(|| {
            ops.iter()
                .filter_map(|op| {
                    let identity = &op.statement.identity;
                    Some((identity.canonical_text().ok()?, identity))
                })
                .min_by(|(a, _), (b, _)| a.cmp(b))
                .map(|(_, identity)| identity)
        })
        .ok_or(DeviceOpError::NoIdentity)?;

    let mut ready = BTreeSet::new();
    let mut following = HashMap::<&str, Vec<&str>>::new();
    let mut remaining = HashMap::new();
    for (&id, candidate) in &candidates {
        let mut count = 0;
        for dep in candidate.deps().filter(|dep| candidates.contains_key(dep)) {
            following.entry(dep).or_default().push(id);
            count += 1;
        }
        remaining.insert(id, count);
        if count == 0 {
            ready.insert(id);
        }
    }

    let mut order = Vec::new();
    while let Some(id) = ready.pop_first() {
        order.push(id);
        remaining.remove(id);
        for child in following.get(id).into_iter().flatten() {
            let count = remaining.get_mut(child).expect("unprocessed dependent");
            *count -= 1;
            if *count == 0 {
                ready.insert(child);
            }
        }
    }

    let play = |voided: &BTreeMap<&str, OpRejection>,
                inactive_removals: &BTreeMap<&str, OpRejection>,
                probe| {
        let mut state = State::default();
        let mut heads = BTreeSet::new();
        let mut rejected = BTreeMap::new();
        let mut applied = HashSet::new();
        for &id in &order {
            let candidate = &candidates[id];
            let result = match *candidate {
                _ if candidate.deps().any(|dep| !candidates.contains_key(dep)) => {
                    Err(OpRejection::UnknownDependency)
                }
                Candidate::Malformed => Err(OpRejection::Malformed),
                Candidate::Signed(_, Err(OpRejection::BadSignature)) => {
                    Err(OpRejection::BadSignature)
                }
                Candidate::Signed(statement, _)
                    if &statement.identity != identity
                        || (statement.kind == DeviceOpKind::Genesis
                            && Some(id) != genesis.map(|(id, _)| id)) =>
                {
                    Err(OpRejection::WrongIdentity)
                }
                Candidate::Signed(statement, proof) => {
                    match voided.get(id).or_else(|| inactive_removals.get(id)) {
                        Some(reason) => Err(*reason),
                        None => state.apply(statement, proof, probe),
                    }
                }
            };
            match result {
                Ok(()) => {
                    for dep in candidate.deps() {
                        heads.remove(dep);
                    }
                    heads.insert(id);
                    applied.insert(id);
                }
                Err(reason) => {
                    rejected.insert(id, reason);
                }
            }
        }
        (state.entries, heads, rejected, applied)
    };

    let (_, _, _, introduced) = play(&BTreeMap::new(), &BTreeMap::new(), true);
    let statements: Vec<_> = order
        .iter()
        .filter_map(|&id| match candidates[id] {
            Candidate::Signed(statement, Ok(()))
                if &statement.identity == identity
                    && candidates[id]
                        .deps()
                        .all(|dep| candidates.contains_key(dep)) =>
            {
                Some((id, statement))
            }
            _ => None,
        })
        .collect();
    let removals: Vec<_> = statements
        .iter()
        .filter(|(id, statement)| {
            statement.kind == DeviceOpKind::RemoveKey && introduced.contains(id)
        })
        .map(|&(id, statement)| {
            let mut past = HashSet::new();
            let mut pending: Vec<_> = candidates[id].deps().collect();
            while let Some(dep) = pending.pop() {
                if past.insert(dep) {
                    pending.extend(candidates.get(dep).into_iter().flat_map(Candidate::deps));
                }
            }
            (id, statement, past)
        })
        .collect();
    let mut conflicts = BTreeMap::new();
    for (id, statement, past) in &removals {
        if removals.iter().any(|(other_id, other, other_past)| {
            id != other_id
                && statement.by == other.key
                && !past.contains(other_id)
                && !other_past.contains(id)
        }) {
            conflicts.insert(*id, OpRejection::SignerNotActive);
        }
    }
    let cascade = |voided: &mut BTreeMap<&'a str, OpRejection>| {
        let mut keys = HashSet::new();
        loop {
            let before = (voided.len(), keys.len());
            for &(id, statement) in &statements {
                let add = statement.kind == DeviceOpKind::AddKey;
                if keys.contains(&statement.by)
                    || (add && keys.contains(&statement.key))
                    || candidates[id].deps().any(|dep| voided.contains_key(dep))
                {
                    voided.entry(id).or_insert(OpRejection::SignerRemoved);
                }
                if add && voided.contains_key(id) && introduced.contains(id) {
                    keys.insert(&statement.key);
                }
            }
            if before == (voided.len(), keys.len()) {
                break;
            }
        }
    };
    cascade(&mut conflicts);
    let mut inactive_removals = BTreeMap::new();
    let mut result = play(&conflicts, &inactive_removals, false);
    loop {
        let mut voided = conflicts.clone();
        let effective = removals.iter().filter(|(id, _, _)| result.3.contains(id));
        for &(removal, target, ref past) in effective.clone() {
            for &(id, statement) in &statements {
                if id != removal && statement.by == target.key && !past.contains(id) {
                    voided.entry(id).or_insert(OpRejection::SignerRemoved);
                }
            }
        }
        cascade(&mut voided);
        let next = play(&voided, &inactive_removals, false);
        let failed = inactive_removals.len();
        for &(id, _, _) in effective.filter(|(id, _, _)| !next.3.contains(id)) {
            inactive_removals.insert(id, next.2[id]);
        }
        if failed == inactive_removals.len() {
            let stable = removals
                .iter()
                .all(|(id, _, _)| result.3.contains(id) == next.3.contains(id));
            result = next;
            if stable {
                break;
            }
        } else {
            // discard the effects of removals that could not apply after the cascade.
            result = play(&conflicts, &inactive_removals, false);
        }
    }
    let (devices, heads, mut rejected, _) = result;
    rejected.extend(remaining.into_keys().map(|id| (id, OpRejection::Malformed)));
    Ok(DeviceSet {
        identity: identity.clone(),
        devices,
        heads: heads.into_iter().map(str::to_owned).collect(),
        rejected: rejected
            .into_iter()
            .map(|(id, reason)| RejectedDeviceOp {
                id: id.to_owned(),
                reason,
            })
            .collect(),
    })
}
