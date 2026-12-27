//! erase this device: remove its own key with the existing device op, retract its backup slot,
//! send the signed history once to its siblings, relays and friends within one window (a relay
//! also gets a signed relay-forget, so it drops and refuses what it holds for this device), then
//! shut the core down and hand the deletion to the host's wipe port. the library deletes nothing.

use std::sync::Arc;

use serde::Serialize;

use crate::{
    identity::PeerKey, protocol::RelayMessage, relay::forget_proof_bytes, social::UnixMillis,
};

use super::{friend, replay, PeerCore, PeerError};

/// how long the final announcement may take; recipients are tried together within it.
pub const ERASE_WINDOW_MS: i64 = 10_000;

/// the host's deletion of everything this device stored: idb and caches, or the data directory.
#[async_trait::async_trait]
pub trait WipePort: Send + Sync {
    async fn wipe(&self) -> std::io::Result<()>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum EraseRecipient {
    Device,
    Relay,
    Friend,
}

/// `sent` means the frame left this device (device-ops carries no acknowledgement) and, for a
/// relay, that it answered the relay-forget.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum EraseOutcome {
    Sent,
    Unreachable,
    TimedOut,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[non_exhaustive]
pub struct EraseNotice {
    pub peer: PeerKey,
    pub to: EraseRecipient,
    pub outcome: EraseOutcome,
}

/// one hub asked to drop this device's backup slot: `retracted` or the backup reason code.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[non_exhaustive]
pub struct EraseRetract {
    pub hub: PeerKey,
    pub outcome: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[non_exhaustive]
pub struct EraseReport {
    pub notified: Vec<EraseNotice>,
    pub backup: Vec<EraseRetract>,
    /// false when the host's wipe failed; the device is removed either way.
    pub wiped: bool,
}

impl PeerCore {
    pub fn wipe_configured(&self) -> bool {
        self.inner.options.wipe.is_some()
    }

    /// removes this device and wipes it. refuses with no side effects when this is the last
    /// active device (`WouldLeaveNoDevices`), when it is not active, or without a wipe port.
    /// `progress` sees each recipient's outcome as it is known.
    pub async fn erase_device(
        &self,
        progress: Option<&(dyn Fn(&EraseNotice) + Send + Sync)>,
    ) -> Result<EraseReport, PeerError> {
        let ctx = &self.inner;
        let wipe = ctx
            .options
            .wipe
            .clone()
            .ok_or(PeerError::Invalid("no wipe port"))?;
        let devices = ctx
            .options
            .devices
            .as_ref()
            .ok_or(super::DeviceChangeRefusal::NotActive)?;
        let me = ctx.options.signer.key().clone();
        // the removal is the only guard: a second erase finds this device no longer active.
        self.remove_device(&me).await?;
        // the store is wiped next; a hub list that cannot be read leaves nothing to report.
        #[cfg(feature = "backup")]
        let backup = super::super::backup::retract_for_erase(ctx)
            .await
            .unwrap_or_default()
            .into_iter()
            .map(|(hub, reason)| EraseRetract {
                hub,
                outcome: reason.as_ref().map_or("retracted", |reason| reason.code()),
            })
            .collect();
        #[cfg(not(feature = "backup"))]
        let backup = Vec::new();
        let mut ops = devices.ops.list(ctx.key()).await?;
        let set = replay(ctx.key(), &ops)?;
        ops.retain(|op| !set.rejected.iter().any(|entry| entry.id == op.id));
        let mut recipients: Vec<(PeerKey, EraseRecipient)> = Vec::new();
        let mut add = |peer: PeerKey, to| {
            if peer != me && !recipients.iter().any(|(known, _)| known == &peer) {
                recipients.push((peer, to));
            }
        };
        for key in ctx.active_devices(ctx.key()).await? {
            add(key, EraseRecipient::Device);
        }
        for relay in super::super::relay::relays_in_use(ctx).await? {
            add(relay, EraseRecipient::Relay);
        }
        let known = ctx.state.lock().await.known.clone();
        let snapshot = ctx.read(ctx.scope(known.iter())).await?;
        for edge in snapshot
            .edges
            .iter()
            .filter(|edge| edge.deleted_at.is_none() && friend(edge.status))
        {
            if let Some(peer) = &edge.peer_key {
                add(peer.clone(), EraseRecipient::Friend);
            }
        }
        let notified = announce(ctx, recipients, ops, progress).await?;
        let _ = self.shutdown().await;
        let wiped = wipe.wipe().await.is_ok();
        Ok(EraseReport {
            notified,
            backup,
            wiped,
        })
    }
}

/// asks `relay` to drop and refuse what it holds for this device, signed by the device key.
async fn forget_at(ctx: &super::Context, relay: &PeerKey) -> bool {
    let signer = &ctx.options.signer;
    let message = signer.key().canonical_text().ok().and_then(|device| {
        let bytes = forget_proof_bytes(&relay.canonical_text().ok()?, &device)?;
        Some(RelayMessage::Forget {
            v: 2,
            sig: signer.sign(&bytes).ok()?,
            device,
        })
    });
    let Some(message) = message else {
        return false;
    };
    matches!(
        super::super::relay::exchange(ctx, relay, &message).await,
        Some(RelayMessage::Removed { .. })
    )
}

/// sends `ops` to every recipient at once and stops waiting when the window closes.
async fn announce(
    ctx: &Arc<super::Context>,
    recipients: Vec<(PeerKey, EraseRecipient)>,
    ops: Vec<crate::devices::DeviceOp>,
    progress: Option<&(dyn Fn(&EraseNotice) + Send + Sync)>,
) -> Result<Vec<EraseNotice>, PeerError> {
    let mut sends = tokio::task::JoinSet::new();
    for (index, (peer, to)) in recipients.iter().cloned().enumerate() {
        let (ctx, ops) = (Arc::clone(ctx), ops.clone());
        let runtime = ctx.runtime.clone();
        sends.spawn_on(
            async move {
                // before the history: a relay that has seen it may no longer serve this device.
                let forgot = to != EraseRecipient::Relay || forget_at(&ctx, &peer).await;
                let stream = match to {
                    EraseRecipient::Device => ctx.options.transport.dial(&peer).await.ok(),
                    _ => ctx.dial_identity(&peer).await.ok(),
                };
                let Some(stream) = stream else {
                    return (index, EraseOutcome::Unreachable);
                };
                let sent = ctx.send_device_history(stream.as_ref(), ops).await;
                stream.close();
                (
                    index,
                    if sent.is_ok() && forgot {
                        EraseOutcome::Sent
                    } else {
                        EraseOutcome::Failed
                    },
                )
            },
            &runtime,
        );
    }
    let (expired, window) = tokio::sync::oneshot::channel();
    let at = UnixMillis::new(ctx.options.clock.now().get() + ERASE_WINDOW_MS)
        .map_err(PeerError::Invalid)?;
    let cancel = ctx.options.clock.schedule(
        at,
        Box::new(move || {
            let _ = expired.send(());
        }),
    );
    tokio::pin!(window);
    let mut outcomes = vec![None; recipients.len()];
    let notice = |index: usize, outcome| {
        let (peer, to) = recipients[index].clone();
        let notice = EraseNotice { peer, to, outcome };
        if let Some(progress) = progress {
            progress(&notice);
        }
        notice
    };
    let mut timed_out = false;
    loop {
        tokio::select! {
            joined = sends.join_next() => match joined {
                Some(Ok((index, outcome))) => outcomes[index] = Some(notice(index, outcome)),
                Some(Err(_)) => {}
                None => break,
            },
            _ = &mut window => {
                timed_out = true;
                break;
            }
        }
    }
    cancel.cancel();
    sends.abort_all();
    let late = if timed_out {
        EraseOutcome::TimedOut
    } else {
        EraseOutcome::Failed
    };
    Ok(outcomes
        .into_iter()
        .enumerate()
        .map(|(index, outcome)| outcome.unwrap_or_else(|| notice(index, late)))
        .collect())
}
