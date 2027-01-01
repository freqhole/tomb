//! the peer's device directory: resolve authenticated keys, share authority and hold proven
//! stranger evidence without persisting it. it uses the device and transport ports, not adapters.
//! remove it by composing peers without device options.

pub(super) mod erase;
pub(in crate::peer) mod link;
pub(super) mod removal;
#[cfg(test)]
mod rename_tests;
pub(super) mod sync;

use std::{
    collections::{HashMap, VecDeque},
    sync::Arc,
};

use tokio::sync::Mutex;

use crate::{
    devices::{
        derive_device_set, device_op_id, recovery_status, refusal_reply, DeviceLimits, DeviceOp,
        DeviceOpKind, DeviceOpStatement, DeviceOpStore, DeviceSet, DeviceStatus, OpRejection,
        RecoveryStatus,
    },
    friend::FriendStatus,
    identity::PeerKey,
    peer::Stream,
    protocol::{
        codec::{
            resolve_sender, DeviceOpsMessage, SenderResolution, DEVICE_OPS_KINDS, MAX_DEVICE_OPS,
        },
        encode_with_registry, RegisteredMessage,
    },
    social::{may_receive_presence, Reachability, UnixMillis},
};

use super::{Context, PeerCore, PeerError, State};
use sync::DeviceAppearance;

#[derive(Clone)]
#[non_exhaustive]
pub struct PeerDeviceOptions {
    pub identity: PeerKey,
    pub ops: Arc<dyn DeviceOpStore>,
    pub limits: DeviceLimits,
    pub sync: Option<sync::PeerSyncOptions>,
}

impl PeerDeviceOptions {
    pub fn new(identity: PeerKey, ops: Arc<dyn DeviceOpStore>) -> Self {
        Self {
            identity,
            ops,
            limits: DeviceLimits::default(),
            sync: None,
        }
    }
}

#[derive(Default)]
pub(super) struct Directory {
    pub(super) gate: Mutex<()>,
    strangers: Mutex<VecDeque<(PeerKey, UnixMillis, Vec<DeviceOp>)>>,
}

pub(super) enum Sender {
    Sibling,
    Friend(PeerKey),
    Removed,
    Suspended(PeerKey),
    Unknown,
}

pub(super) enum AppDeviceIdentity {
    Active(PeerKey),
    Unproven,
    Refused,
}

#[derive(serde::Serialize, zod_gen_derive::ZodSchema)]
pub(in crate::peer) struct BridgeDeviceSnapshot {
    #[serde(rename = "currentKey")]
    current_key: PeerKey,
    now: UnixMillis,
    history: BridgeDeviceHistory,
    #[serde(skip_serializing_if = "Option::is_none")]
    appearance: Option<HashMap<String, DeviceAppearance>>,
}

impl BridgeDeviceSnapshot {
    pub(in crate::peer) fn current_is_active(&self) -> bool {
        self.history
            .set
            .as_ref()
            .is_some_and(|set| own_active(set, &self.current_key))
    }
}

#[derive(serde::Serialize, zod_gen_derive::ZodSchema)]
struct BridgeDeviceHistory {
    set: Option<DeviceSet>,
    ops: Vec<DeviceOp>,
    frozen: bool,
    #[serde(rename = "rulesTooNew")]
    rules_too_new: bool,
    /// set after a restore on this device: waiting for agreement, or why a refusal bars it.
    #[serde(skip_serializing_if = "Option::is_none")]
    recovery: Option<RecoveryStatus>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, thiserror::Error)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum DeviceChangeRefusal {
    #[error("this device or the target is not active")]
    NotActive,
    #[error("cannot remove the last active device")]
    WouldLeaveNoDevices,
    #[error("device operation was refused")]
    Refused,
}

impl PeerCore {
    pub(in crate::peer) fn devices_configured(&self) -> bool {
        self.inner.options.devices.is_some()
    }

    /// reads the signed device set for this identity from its active local device.
    pub async fn own_device_set(&self) -> Result<Option<DeviceSet>, PeerError> {
        let ctx = &self.inner;
        ctx.ensure_hydrated().await?;
        let _gate = ctx.directory.gate.lock().await;
        let (set, _) = ctx.own_device_set().await?;
        if set
            .as_ref()
            .is_some_and(|set| !own_active(set, ctx.options.signer.key()))
        {
            return Err(DeviceChangeRefusal::NotActive.into());
        }
        Ok(set)
    }

    pub(in crate::peer) async fn bridge_device_snapshot(
        &self,
    ) -> Result<Option<BridgeDeviceSnapshot>, PeerError> {
        if self.inner.options.devices.is_none() {
            return Ok(None);
        }
        let _gate = self.inner.directory.gate.lock().await;
        let (set, ops, rules_too_new) = match self.inner.own_device_set().await {
            Ok((set, ops)) => (set, ops, false),
            Err(PeerError::Device(crate::devices::DeviceOpError::DeviceRulesTooNew { .. })) => {
                (None, Vec::new(), true)
            }
            Err(error) => return Err(error),
        };
        let frozen = rules_too_new || set.as_ref().is_some_and(own_frozen);
        let current_key = self.inner.options.signer.key().clone();
        let appearance = if set
            .as_ref()
            .is_some_and(|set| own_active(set, &current_key))
        {
            let held = self.inner.read_device_appearances().await?;
            (!held.is_empty()).then_some(held)
        } else {
            None
        };
        let recovery = match &set {
            Some(set) => recovery_status(
                set,
                &ops,
                &current_key,
                self.inner.recovery_agreed(&ops).await?,
            ),
            None => None,
        };
        // an inactive device sees nothing, unless a refusal of its restore is what barred it.
        let barred = matches!(
            recovery,
            Some(RecoveryStatus::AlreadyUsed | RecoveryStatus::NoLongerWorks)
        );
        if !barred
            && set.as_ref().is_some_and(|set| {
                !set.retired && status(set, &current_key) != Some(DeviceStatus::Active)
            })
        {
            return Err(PeerError::Invalid("this device is not active"));
        }
        Ok(Some(BridgeDeviceSnapshot {
            current_key,
            now: self.inner.options.clock.now(),
            history: BridgeDeviceHistory {
                set,
                ops,
                frozen,
                rules_too_new,
                recovery,
            },
            appearance,
        }))
    }

    pub async fn remove_device(&self, device: &PeerKey) -> Result<(), PeerError> {
        self.change_device(device, DeviceOpKind::RemoveKey).await
    }

    pub async fn restore_device(&self, device: &PeerKey) -> Result<(), PeerError> {
        self.change_device(device, DeviceOpKind::RestoreKey).await
    }

    /// edits the private label of an active device; no device operation is signed.
    pub async fn rename_device(&self, device: &PeerKey, label: &str) -> Result<(), PeerError> {
        self.edit_device_appearance(device, DeviceAppearance::new(Some(label.to_owned()), None))
            .await
    }

    /// reads the private labels and icons on this active device, by canonical key.
    pub async fn device_appearances(&self) -> Result<HashMap<String, DeviceAppearance>, PeerError> {
        let ctx = &self.inner;
        ctx.ensure_hydrated().await?;
        let _gate = ctx.directory.gate.lock().await;
        if !ctx
            .device_set(ctx.key())
            .await?
            .is_some_and(|set| own_active(&set, ctx.options.signer.key()))
        {
            return Err(DeviceChangeRefusal::NotActive.into());
        }
        ctx.read_device_appearances().await
    }

    /// saves a private label or icon, and shares it only over active sibling sync.
    pub async fn edit_device_appearance(
        &self,
        device: &PeerKey,
        edit: DeviceAppearance,
    ) -> Result<(), PeerError> {
        let ctx = &self.inner;
        ctx.ensure_hydrated().await?;
        let state = ctx.state.lock().await;
        let gate = ctx.directory.gate.lock().await;
        let set = match ctx.device_set(ctx.key()).await {
            Ok(Some(set)) => set,
            Ok(None)
            | Err(PeerError::Device(crate::devices::DeviceOpError::DeviceRulesTooNew { .. })) => {
                return Err(DeviceChangeRefusal::NotActive.into());
            }
            Err(error) => return Err(error),
        };
        if !own_active(&set, ctx.options.signer.key())
            || status(&set, device) != Some(DeviceStatus::Active)
        {
            return Err(DeviceChangeRefusal::NotActive.into());
        }
        // the app is stated only by the device itself, at its activity write.
        if edit.app.is_some() || !edit.valid() {
            return Err(PeerError::Invalid("invalid device appearance"));
        }
        ctx.write_device_appearance(device, edit).await?;
        drop(gate);
        drop(state);
        ctx.changed();
        Ok(())
    }

    async fn change_device(&self, device: &PeerKey, kind: DeviceOpKind) -> Result<(), PeerError> {
        let ctx = &self.inner;
        let _changed = ctx.changed_on_return();
        ctx.ensure_hydrated().await?;
        let gate = ctx.directory.gate.lock().await;
        let options = ctx
            .options
            .devices
            .as_ref()
            .ok_or(DeviceChangeRefusal::NotActive)?;
        let mut held = options.ops.list(ctx.key()).await?;
        let signer = ctx.options.signer.as_ref();
        let set = match derive_device_set(ctx.key(), &held) {
            Ok(set) => set,
            Err(crate::devices::DeviceOpError::DeviceRulesTooNew { .. }) => {
                return Err(DeviceChangeRefusal::NotActive.into());
            }
            Err(error) => return Err(error.into()),
        };
        let target = set.devices.iter().find(|entry| &entry.key == device);
        let allowed = matches!(
            (kind, target.map(|entry| entry.status)),
            (DeviceOpKind::RemoveKey, Some(DeviceStatus::Active))
                | (
                    DeviceOpKind::RemoveKey | DeviceOpKind::RestoreKey,
                    Some(DeviceStatus::Suspended)
                )
        );
        if set.retired || status(&set, signer.key()) != Some(DeviceStatus::Active) || !allowed {
            return Err(DeviceChangeRefusal::NotActive.into());
        }
        let statement = DeviceOpStatement::key_change(
            ctx.key(),
            signer.key(),
            device,
            set.heads,
            ctx.options.clock.now(),
            kind,
        );
        let bytes = statement.bytes_for_signing()?;
        held.push(DeviceOp {
            id: device_op_id(&bytes),
            signature: signer.sign(&bytes)?,
            statement,
            accepted: None,
        });
        let op = held.last().unwrap();
        let next = replay(ctx.key(), &held)?;
        if let Some(rejected) = next.rejected.iter().find(|entry| entry.id == op.id) {
            return Err(match rejected.reason {
                OpRejection::WouldLeaveNoDevices => DeviceChangeRefusal::WouldLeaveNoDevices,
                _ => DeviceChangeRefusal::Refused,
            }
            .into());
        }
        if !ctx
            .keep_authority(ctx.key(), std::slice::from_ref(op))
            .await?
        {
            return Err(DeviceChangeRefusal::Refused.into());
        }
        drop(gate);
        if kind == DeviceOpKind::RemoveKey && signer.key() != device {
            if let Err(error) = ctx.queue_device_removal(op).await {
                ctx.finding("device_removal_queue_failed", error);
            }
            #[cfg(feature = "seal")]
            super::sealed::start_sync(ctx, ctx.key());
            return Ok(());
        }
        ctx.publish_device_change().await
    }
}

/// a change to this identity's backup key: arm a new one, or revoke the armed one.
#[cfg(feature = "backup")]
pub(in crate::peer::core) enum BackupChange<'a> {
    Arm(&'a crate::identity::Ed25519Signer),
    Revoke(&'a PeerKey),
}

#[cfg(feature = "backup")]
impl Context {
    /// signs one `add_backup_key` (accepted by the new backup key) or one `remove_key` of the
    /// armed backup key, keeps it and queues it to the same witnesses as a removal.
    pub(in crate::peer::core) async fn change_backup(
        self: &Arc<Self>,
        change: BackupChange<'_>,
    ) -> Result<DeviceOp, PeerError> {
        let _changed = self.changed_on_return();
        self.ensure_hydrated().await?;
        let gate = self.directory.gate.lock().await;
        let options = self
            .options
            .devices
            .as_ref()
            .ok_or(DeviceChangeRefusal::NotActive)?;
        let mut held = options.ops.list(self.key()).await?;
        let signer = self.options.signer.as_ref();
        let set = match derive_device_set(self.key(), &held) {
            Ok(set) => set,
            Err(crate::devices::DeviceOpError::DeviceRulesTooNew { .. }) => {
                return Err(DeviceChangeRefusal::NotActive.into());
            }
            Err(error) => return Err(error.into()),
        };
        if set.retired || status(&set, signer.key()) != Some(DeviceStatus::Active) {
            return Err(DeviceChangeRefusal::NotActive.into());
        }
        let (kind, key, backup) = match change {
            BackupChange::Arm(backup) => (DeviceOpKind::AddBackupKey, backup.key(), Some(backup)),
            BackupChange::Revoke(key) => {
                let armed = set.backup.iter().any(|entry| {
                    &entry.key == key && entry.status == crate::devices::BackupKeyStatus::Armed
                });
                if !armed {
                    return Err(DeviceChangeRefusal::Refused.into());
                }
                (DeviceOpKind::RemoveKey, key, None)
            }
        };
        let mut statement = DeviceOpStatement::key_change(
            self.key(),
            signer.key(),
            key,
            set.heads,
            self.options.clock.now(),
            kind,
        );
        statement.deps.sort_unstable();
        let bytes = statement.bytes_for_signing()?;
        held.push(DeviceOp {
            id: device_op_id(&bytes),
            signature: signer.sign(&bytes)?,
            statement,
            accepted: backup.map(|backup| backup.sign(&bytes)),
        });
        let op = held.last().unwrap().clone();
        let next = replay(self.key(), &held)?;
        if next.rejected.iter().any(|entry| entry.id == op.id)
            || !self
                .keep_authority(self.key(), std::slice::from_ref(&op))
                .await?
        {
            return Err(DeviceChangeRefusal::Refused.into());
        }
        drop(gate);
        if let Err(error) = self.queue_device_removal(&op).await {
            self.finding("device_removal_queue_failed", error);
        }
        #[cfg(feature = "seal")]
        super::sealed::start_sync(self, self.key());
        Ok(op)
    }
}

fn status(set: &DeviceSet, key: &PeerKey) -> Option<DeviceStatus> {
    set.devices
        .iter()
        .find(|entry| &entry.key == key)
        .map(|entry| entry.status)
}

fn own_active(set: &DeviceSet, key: &PeerKey) -> bool {
    !set.retired && status(set, key) == Some(DeviceStatus::Active)
}

fn friend(status: FriendStatus) -> bool {
    matches!(status, FriendStatus::Accepted | FriendStatus::Allowed)
}

fn replay(identity: &PeerKey, ops: &[DeviceOp]) -> Result<DeviceSet, PeerError> {
    let set = derive_device_set(identity, ops)?;
    if set.devices.is_empty() {
        return Err(PeerError::Invalid(
            "device history does not prove its identity",
        ));
    }
    Ok(set)
}

impl Context {
    pub(super) async fn may_dial_admin(&self, target: &PeerKey) -> Result<bool, PeerError> {
        let own = self.options.signer.key();
        Ok(self.device_set(self.key()).await?.map_or_else(
            || own == self.key(),
            |set| {
                !set.retired
                    && status(&set, own) == Some(DeviceStatus::Active)
                    && !matches!(
                        status(&set, target),
                        Some(DeviceStatus::Removed | DeviceStatus::Suspended)
                    )
            },
        ))
    }

    /// resolve the transport key without assuming friendship or consulting app grants.
    /// callers may use the key itself only when there is no signed binding, never on refusal.
    pub(super) async fn app_device_identity(
        &self,
        device: &PeerKey,
        proved: Option<&DeviceSet>,
    ) -> Result<AppDeviceIdentity, PeerError> {
        let Some(options) = &self.options.devices else {
            return Ok(AppDeviceIdentity::Unproven);
        };
        let mut active = match proved {
            Some(set) if !set.retired && status(set, device) == Some(DeviceStatus::Active) => {
                Some(set.identity.clone())
            }
            Some(_) => return Ok(AppDeviceIdentity::Refused),
            None => None,
        };
        for identity in options.ops.identities().await? {
            if proved.is_some_and(|set| set.identity == identity) {
                continue;
            }
            let Some(set) = self.device_set(&identity).await? else {
                continue;
            };
            if proved.is_some_and(|proof| status(&set, &proof.identity).is_some()) {
                return Ok(AppDeviceIdentity::Refused);
            }
            match status(&set, device) {
                Some(DeviceStatus::Active) if !set.retired && active.is_none() => {
                    active = Some(identity);
                }
                None if &identity != device => {}
                _ => return Ok(AppDeviceIdentity::Refused),
            }
        }
        Ok(active.map_or(AppDeviceIdentity::Unproven, AppDeviceIdentity::Active))
    }

    pub(super) async fn device_set(
        &self,
        identity: &PeerKey,
    ) -> Result<Option<DeviceSet>, PeerError> {
        let Some(options) = &self.options.devices else {
            return Ok(None);
        };
        let ops = options.ops.list(identity).await?;
        (!ops.is_empty())
            .then(|| replay(identity, &ops))
            .transpose()
    }

    pub(super) async fn active_devices(
        &self,
        identity: &PeerKey,
    ) -> Result<Vec<PeerKey>, PeerError> {
        let Some(set) = self.device_set(identity).await? else {
            return Ok(vec![identity.clone()]);
        };
        if set.retired {
            return Ok(Vec::new());
        }
        let mut keys: Vec<_> = set
            .devices
            .into_iter()
            .filter(|entry| entry.status == DeviceStatus::Active)
            .map(|entry| entry.key)
            .collect();
        if let Some(position) = keys.iter().position(|key| key == identity) {
            keys[..=position].rotate_right(1);
        }
        Ok(keys)
    }

    pub(super) async fn dial_identity(
        &self,
        identity: &PeerKey,
    ) -> Result<Box<dyn Stream>, PeerError> {
        self.dial_identity_device(identity)
            .await
            .map(|(_, stream)| stream)
    }

    pub(super) async fn dial_identity_device(
        &self,
        identity: &PeerKey,
    ) -> Result<(PeerKey, Box<dyn Stream>), PeerError> {
        let mut error = PeerError::Invalid("identity has no active devices");
        for key in self.active_devices(identity).await? {
            match self.dial_friend(&key, identity).await {
                Ok(stream) => return Ok((key, stream)),
                Err(failed) => error = failed.into(),
            }
        }
        Err(error)
    }

    pub(super) async fn resolve_device(&self, device: &PeerKey) -> Result<Sender, PeerError> {
        let Some(options) = &self.options.devices else {
            return Ok(Sender::Friend(device.clone()));
        };
        let own = self.device_set(self.key()).await?;
        let refs = options.ops.identities().await?;
        let snapshot = self.read(self.scope(refs.iter().chain([device]))).await?;
        let mut friends = Vec::new();
        let mut fallback = false;
        for edge in snapshot
            .edges
            .iter()
            .filter(|edge| edge.deleted_at.is_none() && friend(edge.status))
        {
            let Some(identity) = &edge.peer_key else {
                continue;
            };
            fallback |= identity == device;
            if identity == self.key() || !refs.contains(identity) {
                continue;
            }
            if let Some(set) = self.device_set(identity).await? {
                friends.push(set);
            }
        }
        Ok(
            match resolve_sender(device, self.key(), own.as_ref(), &friends) {
                SenderResolution::OwnSibling => Sender::Sibling,
                SenderResolution::Friend(identity) => Sender::Friend(identity.clone()),
                SenderResolution::Removed(_) => Sender::Removed,
                SenderResolution::Suspended(identity) => Sender::Suspended(identity.clone()),
                SenderResolution::Unknown
                    if fallback
                        && !friends.iter().any(|set| {
                            &set.identity == device || status(set, device).is_some()
                        }) =>
                {
                    Sender::Friend(device.clone())
                }
                SenderResolution::Unknown => Sender::Unknown,
            },
        )
    }

    pub(super) async fn own_device_history(&self) -> Result<Vec<DeviceOp>, PeerError> {
        let (set, ops) = self.own_device_history_with_set().await?;
        if set.is_some_and(|set| set.retired) {
            return Err(PeerError::Invalid("this identity is retired"));
        }
        Ok(ops)
    }

    pub(super) async fn own_device_history_with_set(
        &self,
    ) -> Result<(Option<DeviceSet>, Vec<DeviceOp>), PeerError> {
        let (set, ops) = self.own_device_set().await?;
        if set.as_ref().is_some_and(|set| {
            !set.retired && status(set, self.options.signer.key()) != Some(DeviceStatus::Active)
        }) {
            return Err(PeerError::Invalid("this device is not active"));
        }
        Ok((set, ops))
    }

    /// the own set and its unrejected ops, even when this device is not active.
    pub(super) async fn own_device_set(
        &self,
    ) -> Result<(Option<DeviceSet>, Vec<DeviceOp>), PeerError> {
        let Some(options) = &self.options.devices else {
            return Ok((None, Vec::new()));
        };
        let mut ops = options.ops.list(self.key()).await?;
        if ops.is_empty() && self.key() == self.options.signer.key() {
            return Ok((None, ops));
        }
        let set = replay(self.key(), &ops)?;
        ops.retain(|op| !set.rejected.iter().any(|entry| entry.id == op.id));
        Ok((Some(set), ops))
    }

    pub(super) async fn held_authority(
        &self,
        identity: &PeerKey,
    ) -> Result<Vec<DeviceOp>, PeerError> {
        let Some(options) = &self.options.devices else {
            return Ok(Vec::new());
        };
        let mut held = options.ops.list(identity).await?;
        let mut strangers = self.directory.strangers.lock().await;
        let now = self.options.clock.now().get();
        strangers.retain(|(_, at, _)| now - at.get() < 600_000);
        if let Some((_, _, ops)) = strangers.iter().find(|(peer, _, _)| peer == identity) {
            held.extend_from_slice(ops);
        }
        Ok(held)
    }

    pub(super) async fn keep_authority(
        &self,
        identity: &PeerKey,
        proved: &[DeviceOp],
    ) -> Result<bool, PeerError> {
        let Some(options) = &self.options.devices else {
            return Ok(true);
        };
        if proved.is_empty() {
            return Ok(true);
        }
        let mut strangers = self.directory.strangers.lock().await;
        let existing = strangers.iter().position(|(peer, _, _)| peer == identity);
        if identity == self.key() || self.is_device_friend(identity).await? {
            let mut ops = existing
                .map(|index| strangers[index].2.clone())
                .unwrap_or_default();
            ops.extend_from_slice(proved);
            let result = options.ops.add(identity, &ops, &options.limits).await?;
            if let Some(index) = existing {
                strangers.remove(index);
            }
            if !result.refused.is_empty() {
                self.finding("device_ops_over_quota", result.refused.len());
            }
            if identity == self.key() && !result.accepted.is_empty() {
                match self.device_set(identity).await {
                    Ok(Some(set)) if set.retired => self.freeze_retired(),
                    Ok(_)
                    | Err(PeerError::Device(crate::devices::DeviceOpError::DeviceRulesTooNew {
                        ..
                    })) => {}
                    Err(error) => return Err(error),
                }
            }
            return Ok(result.refused.is_empty() && result.invalid.is_empty());
        }
        let length = existing.map_or(0, |index| strangers[index].2.len());
        if length + proved.len() > 64 {
            self.finding(
                "stranger_authority_too_large",
                "a stranger's device history was not held",
            );
        } else if let Some(index) = existing {
            strangers[index].2.extend_from_slice(proved);
        } else {
            if strangers.len() == 256 {
                strangers.pop_front();
            }
            strangers.push_back((identity.clone(), self.options.clock.now(), proved.to_vec()));
        }
        Ok(true)
    }

    pub(super) async fn adopt_authority(&self, identity: &PeerKey) -> Result<(), PeerError> {
        let Some(options) = &self.options.devices else {
            return Ok(());
        };
        let _gate = self.directory.gate.lock().await;
        let mut strangers = self.directory.strangers.lock().await;
        if let Some(index) = strangers.iter().position(|(peer, _, _)| peer == identity) {
            let (_, at, ops) = &strangers[index];
            if self.options.clock.now().get() - at.get() < 600_000 {
                let result = options.ops.add(identity, ops, &options.limits).await?;
                if !result.refused.is_empty() {
                    self.finding("device_ops_over_quota", result.refused.len());
                }
            }
            strangers.remove(index);
        }
        Ok(())
    }

    async fn is_device_friend(&self, identity: &PeerKey) -> Result<bool, PeerError> {
        Ok(self.friend_standing(identity).await?.1)
    }

    pub(super) async fn friend_standing(
        &self,
        identity: &PeerKey,
    ) -> Result<(bool, bool), PeerError> {
        let snapshot = self.read(self.scope([identity])).await?;
        let mut edges = snapshot
            .edges
            .iter()
            .filter(|edge| edge.peer_key.as_ref() == Some(identity) && edge.deleted_at.is_none())
            .peekable();
        Ok((
            edges.peek().is_some(),
            edges.any(|edge| friend(edge.status)),
        ))
    }

    pub(super) async fn receive_device_ops(
        &self,
        device: &PeerKey,
        sender: Sender,
        message: DeviceOpsMessage,
        stream: &dyn Stream,
        opening: bool,
    ) -> Result<bool, PeerError> {
        // admin and sibling sync take state before the device directory.
        let state = self.state.lock().await;
        let _gate = self.directory.gate.lock().await;
        let quiet = state.reachability == Reachability::Nobody;
        drop(state);
        let own = message.identity == *self.key();
        let receipt = message.ops.len() == 1;
        let remove = (opening || receipt)
            .then(|| removal::removal_proof(&message))
            .flatten()
            .cloned();
        let registered = !own && !self.is_device_friend(&message.identity).await?;
        if registered
            && (remove.is_none()
                || self.options.resource_host.is_none()
                || quiet
                || !self
                    .app_peers_unblocked(&[&message.identity, device])
                    .await?)
        {
            return Ok(false);
        }
        let authenticate = match sender {
            Sender::Removed => return Ok(false),
            Sender::Sibling if own => Some(device),
            Sender::Suspended(ref identity) if own && identity == self.key() => Some(device),
            Sender::Sibling | Sender::Suspended(_) => return Ok(false),
            Sender::Friend(ref identity) if !own && identity != &message.identity => {
                if registered {
                    return Ok(false);
                }
                None
            }
            _ if !own => Some(device),
            _ => return Ok(false),
        };
        // a refused recovery is answered once, on the opening message, with what defeats it.
        let recovery = (opening
            && !own
            && message
                .ops
                .last()
                .is_some_and(|op| op.statement.kind == DeviceOpKind::RecoverKey))
        .then(|| message.ops.clone());
        if !self
            .learn_device_ops(&message.identity, message.ops, authenticate, registered)
            .await?
        {
            if let (Some(carried), Some(options)) = (recovery, &self.options.devices) {
                let held = options.ops.list(&message.identity).await?;
                let reply = refusal_reply(&message.identity, &held, &carried);
                if !reply.is_empty() && reply.len() <= MAX_DEVICE_OPS {
                    let _ = send_ops(stream, message.identity, reply).await;
                }
            }
            return Ok(false);
        }
        let active = self.active_devices(&message.identity).await?;
        drop(_gate);
        #[cfg(feature = "seal")]
        if !self.network_stopped.is_cancelled() {
            super::sealed::start_sync(self, &message.identity);
        }
        self.state
            .lock()
            .await
            .presence
            .prune(&message.identity, &active);
        if let Some(op) = remove.filter(|_| receipt && !own) {
            // a single-op receipt request is distinct from a regular full-history announcement.
            let _ = send_ops(stream, message.identity, vec![op]).await;
        }
        Ok(true)
    }

    async fn learn_device_ops(
        &self,
        identity: &PeerKey,
        carried: Vec<DeviceOp>,
        authenticate: Option<&PeerKey>,
        registered: bool,
    ) -> Result<bool, PeerError> {
        let Some(options) = &self.options.devices else {
            return Ok(false);
        };
        if carried.is_empty()
            || carried
                .iter()
                .any(|op| !crate::devices::proves_op(identity, op))
        {
            return Ok(false);
        }
        let mut held = options.ops.list(identity).await?;
        if registered && held.is_empty() {
            return Ok(false);
        }
        let before = (!held.is_empty())
            .then(|| replay(identity, &held))
            .transpose()?;
        let sender_status = authenticate.and_then(|key| status(before.as_ref()?, key));
        if sender_status == Some(DeviceStatus::Removed) {
            return Ok(false);
        }
        let size = held.len();
        held.extend(carried);
        let next = replay(identity, &held)?;
        if authenticate.is_some_and(|key| {
            sender_status != Some(DeviceStatus::Active)
                && status(&next, key) != Some(DeviceStatus::Active)
        }) || held[size..]
            .iter()
            .any(|op| next.rejected.iter().any(|entry| entry.id == op.id))
        {
            return Ok(false);
        }
        let kept = if registered {
            self.keep_app_request_proof(identity, &held[size..]).await?;
            true
        } else {
            self.keep_authority(identity, &held[size..]).await?
        };
        if kept && !next.retired && own_frozen(&next) {
            self.finding(
                "device_conflict",
                "a device conflict suspended all active devices",
            );
        }
        Ok(kept)
    }

    pub(in crate::peer::core) async fn announce_devices(
        &self,
        state: &State,
        peer: &PeerKey,
        stream: &dyn Stream,
    ) -> Result<(), PeerError> {
        if self.options.devices.is_none()
            || matches!(state.reachability, crate::social::Reachability::Nobody)
        {
            return Ok(());
        }
        let snapshot = self.read(self.scope([peer])).await?;
        let edge = snapshot.edges.iter().find(|edge| {
            edge.peer_key.as_ref() == Some(peer) && edge.deleted_at.is_none() && friend(edge.status)
        });
        if edge.is_none() || !may_receive_presence(state.audience, edge) {
            return Ok(());
        }
        self.send_device_history(stream, self.own_device_history().await?)
            .await
    }

    pub(super) async fn publish_device_change(&self) -> Result<(), PeerError> {
        if self.own_device_history().await.is_err() {
            return Ok(());
        }
        #[cfg(feature = "seal")]
        super::sealed::start_sync(self, self.key());
        let state = self.state.lock().await;
        let snapshot = self.read(self.scope(state.known.iter())).await?;
        for peer in snapshot
            .edges
            .iter()
            .filter(|edge| {
                edge.deleted_at.is_none()
                    && friend(edge.status)
                    && may_receive_presence(state.audience, Some(edge))
            })
            .filter_map(|edge| edge.peer_key.as_ref())
        {
            if let Ok(stream) = self.dial_identity(peer).await {
                let result = self.announce_devices(&state, peer, stream.as_ref()).await;
                stream.close();
                if let Err(error) = result {
                    self.finding("device_ops_send_failed", error);
                }
            }
        }
        Ok(())
    }

    pub(super) async fn send_device_history(
        &self,
        stream: &dyn Stream,
        ops: Vec<DeviceOp>,
    ) -> Result<(), PeerError> {
        send_ops(stream, self.key().clone(), ops).await
    }
}

async fn send_ops(
    stream: &dyn Stream,
    identity: PeerKey,
    ops: Vec<DeviceOp>,
) -> Result<(), PeerError> {
    if !ops.is_empty() {
        let message = DeviceOpsMessage::new(identity, ops);
        let value =
            encode_with_registry(&RegisteredMessage::Registered(message), DEVICE_OPS_KINDS)?;
        stream.send(super::frame::encode(&value)?).await?;
    }
    Ok(())
}

fn own_frozen(set: &DeviceSet) -> bool {
    set.retired
        || !set
            .devices
            .iter()
            .any(|entry| entry.status == DeviceStatus::Active)
}
