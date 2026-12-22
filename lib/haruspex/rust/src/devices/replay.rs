use std::collections::{BTreeMap, BTreeSet, HashMap};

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
                entry.status = DeviceStatus::Removed;
                entry.removed_by = Some(by.clone());
                entry.removed_at = Some(*at);
                self.active -= 1;
            }
        }
        Ok(())
    }
}

/// derives a set from all known operations. with no genesis, the identity is only a claim.
pub fn derive_device_set(ops: &[DeviceOp]) -> Result<DeviceSet, DeviceOpError> {
    let mut candidates: BTreeMap<&str, Candidate<'_>> = BTreeMap::new();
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

    let mut state = State::default();
    let mut heads = BTreeSet::new();
    let mut rejected = BTreeMap::new();
    while let Some(id) = ready.pop_first() {
        let candidate = &candidates[id];
        let result = match *candidate {
            _ if candidate.deps().any(|dep| !candidates.contains_key(dep)) => {
                Err(OpRejection::UnknownDependency)
            }
            Candidate::Malformed => Err(OpRejection::Malformed),
            Candidate::Signed(_, Err(OpRejection::BadSignature)) => Err(OpRejection::BadSignature),
            Candidate::Signed(statement, _)
                if &statement.identity != identity
                    || (statement.kind == DeviceOpKind::Genesis
                        && Some(id) != genesis.map(|(id, _)| id)) =>
            {
                Err(OpRejection::WrongIdentity)
            }
            Candidate::Signed(statement, proof) => state.apply(statement, proof),
        };
        match result {
            Ok(()) => {
                for dep in candidate.deps() {
                    heads.remove(dep);
                }
                heads.insert(id);
            }
            Err(reason) => {
                rejected.insert(id, reason);
            }
        }

        remaining.remove(id);
        for child in following.get(id).into_iter().flatten() {
            let count = remaining.get_mut(child).expect("unprocessed dependent");
            *count -= 1;
            if *count == 0 {
                ready.insert(child);
            }
        }
    }
    rejected.extend(remaining.into_keys().map(|id| (id, OpRejection::Malformed)));
    Ok(DeviceSet {
        identity: identity.clone(),
        devices: state.entries,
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
