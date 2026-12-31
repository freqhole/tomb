use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use crate::{
    devices::{DeviceOp, DeviceOpKind},
    identity::PeerKey,
    protocol::codec::{DeviceOpsMessage, MAX_DEVICE_OPS},
    social::{UnixMillis, MAX_UNIX_MILLIS},
};

use super::{friend, Context, PeerError};
use crate::peer::core::{
    access::joined_apps,
    frame::{self, WireMessage},
    outbox::{OutboxDelivery, OutboxDraft, OutboxHandler, OutboxItem, OUTBOX_UNREACHABLE},
    timers::Timer,
};

pub(in crate::peer::core) const REMOVAL_OUTBOX: &str = "device-removal";
pub(in crate::peer::core) struct RemovalOutbox;

// only include the signed dependencies of this removal, not later or unrelated device changes.
fn evidence<'a>(history: &'a [DeviceOp], removal: &'a DeviceOp) -> Vec<&'a DeviceOp> {
    let by_id: HashMap<_, _> = history.iter().map(|op| (op.id.as_str(), op)).collect();
    let mut seen = HashSet::new();
    let mut pending = vec![removal];
    while let Some(op) = pending.pop() {
        if seen.insert(op.id.as_str()) {
            pending.extend(
                op.statement
                    .deps
                    .iter()
                    .filter_map(|id| by_id.get(id.as_str()).copied()),
            );
        }
    }
    history
        .iter()
        .filter(|op| op.id != removal.id && seen.contains(op.id.as_str()))
        .chain([removal])
        .collect()
}

pub(super) fn removal_proof(message: &DeviceOpsMessage) -> Option<&DeviceOp> {
    message.ops.last().filter(|op| {
        op.statement.kind == DeviceOpKind::RemoveKey
            && evidence(&message.ops, op).len() == message.ops.len()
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
        for target in self.removal_targets().await? {
            let mut tx = self.options.store.begin().await?;
            let draft = OutboxDraft {
                id: self.options.ids.next(REMOVAL_OUTBOX),
                kind: REMOVAL_OUTBOX.into(),
                target,
                payload_ref: removal.id.clone(),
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
        match ctx.is_device_friend(&item.target).await {
            Ok(true) => {}
            Ok(false) => match joined_apps::list(ctx.options.store.as_ref()).await {
                Ok(apps) if apps.iter().any(|app| app.authority == item.target) => {}
                Ok(_) => return OutboxDelivery::Cancelled,
                Err(_) => return retry(),
            },
            Err(_) => return retry(),
        }
        let Ok(history) = ctx.own_device_history().await else {
            return retry();
        };
        let Some(op) = history.iter().find(|op| op.id == item.payload_ref) else {
            return OutboxDelivery::Cancelled;
        };
        let evidence = evidence(&history, op);
        // a newly eligible destination must not learn private device labels from a dependency.
        let shareable = (2..=MAX_DEVICE_OPS).contains(&evidence.len())
            && evidence.iter().all(|op| op.statement.label.is_none());
        let Ok(stream) = ctx.dial_identity(&item.target).await else {
            return retry();
        };
        let result = ctx
            .with_deadline(async {
                if shareable {
                    ctx.send_device_history(stream.as_ref(), evidence.into_iter().cloned().collect())
                        .await?;
                }
                ctx.send_device_history(stream.as_ref(), vec![op.clone()]).await?;
                let ack = stream
                    .next_frame()
                    .await?
                    .and_then(|bytes| frame::decode_wire(&bytes).ok());
                Ok(matches!(ack, Some(WireMessage::Devices(ack))
                    if ack.identity == *ctx.key() && ack.ops.as_slice() == std::slice::from_ref(op)))
            })
            .await;
        stream.close();
        if matches!(result, Ok(true)) {
            OutboxDelivery::Accepted
        } else {
            retry()
        }
    }

    fn retry_early_after_unreachable(&self) -> bool {
        true
    }
}
