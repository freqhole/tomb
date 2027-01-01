use std::{collections::HashSet, sync::Arc};

use crate::{
    devices::{DeviceOp, DeviceOpKind, DeviceStatus},
    identity::PeerKey,
    protocol::codec::{DeviceOpsMessage, MAX_DEVICE_OPS},
    social::{UnixMillis, MAX_UNIX_MILLIS},
};

use super::{friend, Context, PeerError};
use crate::peer::core::{
    access::joined_apps,
    frame::{self, WireMessage},
    outbox::{
        OutboxDelivery, OutboxDraft, OutboxHandler, OutboxItem, OutboxStatus, OUTBOX_UNREACHABLE,
    },
    timers::Timer,
};

pub(in crate::peer::core) const REMOVAL_OUTBOX: &str = "device-removal";
pub(in crate::peer::core) struct RemovalOutbox;

// only include the signed dependencies of this removal, not later or unrelated device changes.
use crate::devices::dependency_closure as evidence;

/// a removal, recovery or backup-key arm that ends its own dependency closure; its sender gets
/// the echo back.
pub(super) fn removal_proof(message: &DeviceOpsMessage) -> Option<&DeviceOp> {
    message.ops.last().filter(|op| {
        matches!(
            op.statement.kind,
            DeviceOpKind::RemoveKey | DeviceOpKind::RecoverKey | DeviceOpKind::AddBackupKey
        ) && evidence(&message.ops, op).len() == message.ops.len()
    })
}

impl Context {
    async fn removal_targets(&self) -> Result<HashSet<PeerKey>, PeerError> {
        let known = self.state.lock().await.known.clone();
        let snapshot = self.read(self.scope(known.iter())).await?;
        let apps = joined_apps::list(self.options.store.as_ref()).await?;
        Ok(snapshot
            .edges
            .into_iter()
            .filter(|edge| edge.deleted_at.is_none() && friend(edge.status))
            .filter_map(|edge| edge.peer_key)
            .chain(apps.into_iter().map(|app| app.authority))
            .filter(|peer| peer != self.key())
            .collect())
    }

    pub(super) async fn queue_device_removal(
        self: &Arc<Self>,
        removal: &DeviceOp,
    ) -> Result<(), PeerError> {
        let targets = self.removal_targets().await?;
        self.queue_witnesses(removal, targets).await
    }

    /// this device's recovery, when the file's backup key signed it.
    #[cfg(feature = "backup")]
    pub(in crate::peer::core) async fn own_recovery(
        &self,
        file_ops: &[DeviceOp],
    ) -> Option<DeviceOp> {
        let (_, history) = self.own_device_history_with_set().await.ok()?;
        history.into_iter().find(|op| {
            op.statement.kind == DeviceOpKind::RecoverKey
                && &op.statement.key == self.options.signer.key()
                && file_ops.iter().any(|arm| {
                    arm.statement.kind == DeviceOpKind::AddBackupKey
                        && arm.statement.key == op.statement.by
                })
        })
    }

    /// after a restore, sends this device's recovery to the file's witnesses once.
    #[cfg(feature = "backup")]
    pub(in crate::peer::core) async fn queue_recovery(
        self: &Arc<Self>,
        file_ops: &[DeviceOp],
        witnesses: HashSet<PeerKey>,
    ) -> Result<(), PeerError> {
        let Some(recovery) = self.own_recovery(file_ops).await else {
            return Ok(());
        };
        let queued = self.outbox_items(REMOVAL_OUTBOX).await?;
        if queued.iter().any(|item| item.payload_ref == recovery.id) {
            return Ok(());
        }
        let targets = witnesses
            .into_iter()
            .filter(|peer| peer != self.key())
            .collect();
        self.queue_witnesses(&recovery, targets).await
    }

    /// `None` with no witness asked, else whether one echoed the recovery of this device.
    pub(super) async fn recovery_agreed(
        &self,
        ops: &[DeviceOp],
    ) -> Result<Option<bool>, PeerError> {
        let Some(recovery) = ops.iter().find(|op| {
            op.statement.kind == DeviceOpKind::RecoverKey
                && &op.statement.key == self.options.signer.key()
        }) else {
            return Ok(None);
        };
        let items = self.outbox_items(REMOVAL_OUTBOX).await?;
        let mut asked = items
            .iter()
            .filter(|item| item.payload_ref == recovery.id)
            .peekable();
        Ok(asked
            .peek()
            .is_some()
            .then(|| asked.any(|item| item.status == OutboxStatus::Delivered)))
    }

    async fn queue_witnesses(
        self: &Arc<Self>,
        op: &DeviceOp,
        targets: HashSet<PeerKey>,
    ) -> Result<(), PeerError> {
        for target in targets {
            let mut tx = self.options.store.begin().await?;
            let draft = OutboxDraft {
                id: self.options.ids.next(REMOVAL_OUTBOX),
                kind: REMOVAL_OUTBOX.into(),
                target,
                payload_ref: op.id.clone(),
                expires_at: Some(UnixMillis::new(MAX_UNIX_MILLIS).expect("valid outbox deadline")),
            };
            match self.outbox_insert(tx.as_mut(), draft).await {
                Ok(_) => tx.commit().await?,
                Err(error) => {
                    tx.rollback_checked().await?;
                    self.finding("device_removal_queue_failed", error);
                }
            }
        }
        self.fire(Timer::OutboxReachable(None, Some(REMOVAL_OUTBOX.into())));
        Ok(())
    }
}

#[async_trait::async_trait]
impl OutboxHandler for RemovalOutbox {
    async fn send(&self, ctx: &Context, item: &OutboxItem) -> OutboxDelivery {
        let retry = || OutboxDelivery::Retry(OUTBOX_UNREACHABLE.into());
        let Ok((set, history)) = ctx.own_device_set().await else {
            return retry();
        };
        let Some(op) = history.iter().find(|op| op.id == item.payload_ref) else {
            return OutboxDelivery::Cancelled;
        };
        let active = set.as_ref().is_some_and(|set| {
            !set.retired
                && set.devices.iter().any(|entry| {
                    &entry.key == ctx.options.signer.key() && entry.status == DeviceStatus::Active
                })
        });
        // a recovery goes to the file's witnesses, friends or not, until a refusal bars this device.
        if op.statement.kind == DeviceOpKind::RecoverKey {
            if !active {
                return OutboxDelivery::Cancelled;
            }
        } else {
            match ctx.is_device_friend(&item.target).await {
                Ok(true) => {}
                Ok(false) => match joined_apps::list(ctx.options.store.as_ref()).await {
                    Ok(apps) if apps.iter().any(|app| app.authority == item.target) => {}
                    Ok(_) => return OutboxDelivery::Cancelled,
                    Err(_) => return retry(),
                },
                Err(_) => return retry(),
            }
            if !active {
                return retry();
            }
        }
        let evidence = evidence(&history, op);
        let shareable = (2..=MAX_DEVICE_OPS).contains(&evidence.len());
        let Ok(stream) = ctx.dial_identity(&item.target).await else {
            return retry();
        };
        let result = ctx
            .with_deadline(async {
                if shareable {
                    ctx.send_device_history(
                        stream.as_ref(),
                        evidence.into_iter().cloned().collect(),
                    )
                    .await?;
                }
                ctx.send_device_history(stream.as_ref(), vec![op.clone()])
                    .await?;
                let ack = stream
                    .next_frame()
                    .await?
                    .and_then(|bytes| frame::decode_wire(&bytes).ok());
                Ok(match ack {
                    Some(WireMessage::Devices(ack)) if ack.identity == *ctx.key() => Some(ack.ops),
                    _ => None,
                })
            })
            .await;
        stream.close();
        match result {
            Ok(Some(ops)) if ops.as_slice() == std::slice::from_ref(op) => {
                // the unchanged echo verifies this device to the witness; only then ask it.
                #[cfg(feature = "backup")]
                if op.statement.kind == DeviceOpKind::RecoverKey {
                    if let Some(ctx) = ctx.weak.upgrade() {
                        if let Err(error) = ctx.reconcile_people(&item.target).await {
                            ctx.finding("restore_people_check_failed", error);
                        }
                    }
                }
                OutboxDelivery::Accepted
            }
            // a refusal carries what defeats the recovery; replay decides, the witness isn't trusted.
            Ok(Some(ops)) if op.statement.kind == DeviceOpKind::RecoverKey => {
                let _gate = ctx.directory.gate.lock().await;
                match ctx.learn_device_ops(ctx.key(), ops, None, false).await {
                    Ok(true) => {
                        ctx.changed();
                        OutboxDelivery::Cancelled
                    }
                    _ => retry(),
                }
            }
            _ => retry(),
        }
    }

    fn retry_early_after_unreachable(&self) -> bool {
        true
    }
}
