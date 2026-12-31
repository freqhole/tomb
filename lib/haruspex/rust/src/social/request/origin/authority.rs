use std::collections::HashSet;

use serde::Deserialize;

use crate::devices::{derive_device_set, DeviceOp, DeviceOpKind, DeviceStatus};
use crate::identity::{verify_signature, PeerKey};
use crate::protocol::codec::{FriendSignature, MAX_FRIEND_AUTHORITY};

use super::{statement_bytes, RelayEvent, RelayOriginBinding, SignedOriginVerifier};

#[derive(Deserialize)]
#[serde(untagged)]
enum Evidence {
    Carried {
        signature: FriendSignature,
        authority: Vec<DeviceOp>,
    },
    Signature(FriendSignature),
}

impl SignedOriginVerifier {
    /// `device` is the authenticated key on a direct stream and absent for a relayed statement.
    /// the returned operations are safe to store only if the host permits holding this identity.
    pub fn verify_evidence(
        &self,
        evidence: &[u8],
        binding: &RelayOriginBinding,
        device: Option<&PeerKey>,
        stored: &[DeviceOp],
    ) -> Option<Vec<DeviceOp>> {
        match serde_json::from_slice(evidence).ok()? {
            Evidence::Carried {
                signature,
                authority,
            } => self.verify_authority(&signature, binding, device, stored, &authority),
            Evidence::Signature(signature) => {
                self.verify_authority(&signature, binding, device, stored, &[])
            }
        }
    }

    pub fn verify_authority(
        &self,
        signature: &FriendSignature,
        binding: &RelayOriginBinding,
        device: Option<&PeerKey>,
        stored: &[DeviceOp],
        carried: &[DeviceOp],
    ) -> Option<Vec<DeviceOp>> {
        let from = match &binding.event {
            RelayEvent::Request(request) => &request.from,
            RelayEvent::Outcome(outcome) if outcome.from == outcome.resolved_by => &outcome.from,
            RelayEvent::Outcome(_) => return None,
        };
        let signer = signature.by().unwrap_or(from);
        if device.is_some_and(|device| device != signer)
            || carried.len() > MAX_FRIEND_AUTHORITY
            || !verify_signature(
                signer,
                &statement_bytes(binding).ok()?,
                signature.signature(),
            )
        {
            return None;
        }
        if stored.is_empty() && carried.is_empty() {
            return (signer == from).then(Vec::new);
        }
        if carried.iter().any(|op| {
            let statement = &op.statement;
            if &statement.identity != from {
                return true;
            }
            let Ok(bytes) = crate::devices::device_op_statement_bytes(statement) else {
                return true;
            };
            crate::devices::device_op_id(&bytes) != op.id
                || !verify_signature(&statement.by, &bytes, &op.signature)
                || match statement.kind {
                    kind if kind.accepts() => !op
                        .accepted
                        .as_ref()
                        .is_some_and(|proof| verify_signature(&statement.key, &bytes, proof)),
                    _ => op.accepted.is_some(),
                }
        }) {
            return None;
        }
        let combined: Vec<_> = stored.iter().chain(carried).cloned().collect();
        let set = derive_device_set(from, &combined).ok()?;
        if &set.identity != from
            || set.retired
            || !set
                .devices
                .iter()
                .any(|entry| &entry.key == signer && entry.status == DeviceStatus::Active)
            || carried
                .iter()
                .any(|op| set.rejected.iter().any(|rejected| rejected.id == op.id))
        {
            return None;
        }
        if !carried.is_empty()
            && stored.iter().any(|op| {
                op.statement.kind == DeviceOpKind::RemoveKey && &op.statement.key == signer
            })
            && derive_device_set(from, stored)
                .ok()?
                .devices
                .iter()
                .any(|entry| &entry.key == signer && entry.status == DeviceStatus::Removed)
        {
            return None;
        }
        let mut known: HashSet<_> = stored.iter().map(|op| &op.id).collect();
        Some(
            carried
                .iter()
                .filter(|op| known.insert(&op.id))
                .cloned()
                .collect(),
        )
    }
}
