//! erase this device: remove its own key with the existing device op, retract its backup slot,
//! send the signed history once to its siblings, relays and friends within one window (a relay
//! also gets a signed relay-forget, so it drops and refuses what it holds for this device), then
//! shut the core down and hand the deletion to the host's wipe port. the library deletes nothing.

use std::{
    future::Future,
    sync::{atomic::Ordering, Arc},
};

use serde::Serialize;
use zod_gen_derive::ZodSchema;

use crate::{
    devices::{
        admit_device_ops, device_op_id, DeviceOp, DeviceOpKind, DeviceOpStatement, DeviceStatus,
    },
    identity::PeerKey,
    protocol::RelayMessage,
    relay::forget_proof_bytes,
    social::UnixMillis,
};

use super::{friend, replay, status, Context, DeviceChangeRefusal, PeerCore, PeerError};

/// how long the final announcement may take; recipients are tried together within it.
pub const ERASE_WINDOW_MS: i64 = 10_000;

/// the host's deletion of everything this device stored: idb and caches, or the data directory.
#[async_trait::async_trait]
pub trait WipePort: Send + Sync {
    async fn wipe(&self) -> std::io::Result<()>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ZodSchema)]
#[non_exhaustive]
pub enum EraseRecipient {
    #[serde(rename = "device")]
    Device,
    #[serde(rename = "relay")]
    Relay,
    #[serde(rename = "friend")]
    Friend,
}

/// `sent` means the frame left this device (device-ops carries no acknowledgement) and, for a
/// relay, that it answered the relay-forget.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ZodSchema)]
#[non_exhaustive]
pub enum EraseOutcome {
    #[serde(rename = "sent")]
    Sent,
    #[serde(rename = "unreachable")]
    Unreachable,
    #[serde(rename = "timed_out")]
    TimedOut,
    #[serde(rename = "failed")]
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ZodSchema)]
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ZodSchema)]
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
        self.erase(false, progress).await
    }

    /// retires the identity and revokes its devices before announcing and wiping this device.
    pub async fn destroy_identity(
        &self,
        progress: Option<&(dyn Fn(&EraseNotice) + Send + Sync)>,
    ) -> Result<EraseReport, PeerError> {
        self.erase(true, progress).await
    }

    /// wipes an already removed or retired device without sending any notices.
    pub async fn wipe_local(&self) -> Result<EraseReport, PeerError> {
        let ctx = &self.inner;
        let wipe = ctx
            .options
            .wipe
            .as_ref()
            .ok_or(PeerError::Invalid("no wipe port"))?;
        let mut wiped = ctx.local_wipe.lock().await;
        if !*wiped {
            let set = ctx
                .device_set(ctx.key())
                .await?
                .ok_or(DeviceChangeRefusal::NotActive)?;
            if !set.retired && status(&set, ctx.options.signer.key()) != Some(DeviceStatus::Removed)
            {
                return Err(DeviceChangeRefusal::NotActive.into());
            }
            *wiped = self.shutdown_and_wipe(wipe.as_ref()).await?;
        }
        Ok(EraseReport {
            notified: Vec::new(),
            backup: Vec::new(),
            wiped: *wiped,
        })
    }

    async fn shutdown_and_wipe(&self, wipe: &dyn WipePort) -> Result<bool, PeerError> {
        self.shutdown().await?;
        if let Err(error) = wipe.wipe().await {
            self.inner.finding("wipe_failed", error);
            return Ok(false);
        }
        Ok(true)
    }

    async fn erase(
        &self,
        destroy: bool,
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
        let mut wiped = ctx.local_wipe.lock().await;
        if *wiped {
            return Err(DeviceChangeRefusal::NotActive.into());
        }
        ctx.ensure_hydrated().await?;
        let mut recipients: Vec<(PeerKey, EraseRecipient)> = Vec::new();
        let mut add = |peer: PeerKey, to| {
            if peer != me && !recipients.iter().any(|(known, _)| known == &peer) {
                recipients.push((peer, to));
            }
        };
        for key in ctx.active_devices(ctx.key()).await? {
            add(key, EraseRecipient::Device);
        }
        for relay in super::super::relay::used_app_relay_keys(ctx).await? {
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
        // before the removal: a relay hub that learns of it, from here or from a sibling, no
        // longer serves this device, so the forgets and the backup retract go first.
        {
            let set = replay(ctx.key(), &devices.ops.list(ctx.key()).await?)?;
            if set.retired || status(&set, &me) != Some(DeviceStatus::Active) {
                return Err(DeviceChangeRefusal::NotActive.into());
            }
            if !destroy
                && !set
                    .devices
                    .iter()
                    .any(|entry| entry.key != me && entry.status == DeviceStatus::Active)
            {
                return Err(DeviceChangeRefusal::WouldLeaveNoDevices.into());
            }
        }
        let mut forgot = Vec::new();
        #[cfg(feature = "backup")]
        let mut backup = Vec::new();
        #[cfg(not(feature = "backup"))]
        let backup = Vec::new();
        within_erase_window(ctx.options.clock.as_ref(), async {
            tokio::join!(
                async {
                    for (relay, _) in recipients
                        .iter()
                        .filter(|(_, to)| *to == EraseRecipient::Relay)
                    {
                        if forget_at(ctx, relay).await {
                            forgot.push(relay.clone());
                        }
                    }
                },
                async {
                    #[cfg(feature = "backup")]
                    match super::super::backup::retract_for_erase(ctx, destroy).await {
                        Ok(results) => {
                            backup = results
                                .into_iter()
                                .map(|(hub, reason)| EraseRetract {
                                    hub,
                                    outcome: reason
                                        .as_ref()
                                        .map_or("retracted", |reason| reason.code()),
                                })
                                .collect();
                        }
                        Err(error) => ctx.finding("backup_retract_failed", error),
                    }
                }
            );
        })
        .await;
        let mut retirement = Retirement {
            ctx,
            committed: false,
        };
        let mut ops = if destroy {
            let _gate = ctx.directory.gate.lock().await;
            let mut held = devices.ops.list(ctx.key()).await?;
            let set = replay(ctx.key(), &held)?;
            if set.retired || status(&set, &me) != Some(DeviceStatus::Active) {
                return Err(DeviceChangeRefusal::NotActive.into());
            }
            let mut heads = set.heads;
            let mut batch = Vec::new();
            let mut append = |key, kind| -> Result<(), PeerError> {
                let statement = DeviceOpStatement::key_change(
                    ctx.key(),
                    &me,
                    key,
                    std::mem::take(&mut heads),
                    ctx.options.clock.now(),
                    kind,
                );
                let bytes = statement.bytes_for_signing()?;
                let id = device_op_id(&bytes);
                heads.push(id.clone());
                batch.push(DeviceOp {
                    id,
                    signature: ctx.options.signer.sign(&bytes)?,
                    statement,
                    accepted: None,
                });
                Ok(())
            };
            for entry in set
                .devices
                .iter()
                .filter(|entry| entry.key != me && entry.status != DeviceStatus::Removed)
            {
                append(&entry.key, DeviceOpKind::RemoveKey)?;
            }
            // retirement revokes the last signer's authority without weakening ordinary removal.
            append(ctx.key(), DeviceOpKind::IdentityRetired)?;
            let admitted = admit_device_ops(ctx.key(), &held, &batch, &devices.limits)?;
            if !admitted.refused.is_empty() || !admitted.invalid.is_empty() {
                return Err(DeviceChangeRefusal::Refused.into());
            }
            held.extend(batch.iter().cloned());
            let next = replay(ctx.key(), &held)?;
            if !next.retired
                || batch
                    .iter()
                    .any(|op| next.rejected.iter().any(|entry| entry.id == op.id))
            {
                return Err(DeviceChangeRefusal::Refused.into());
            }
            ctx.announcing_retirement.store(true, Ordering::Release);
            if !ctx.keep_authority(ctx.key(), &batch).await? {
                return Err(DeviceChangeRefusal::Refused.into());
            }
            retirement.committed = true;
            held
        } else {
            self.remove_device(&me).await?;
            devices.ops.list(ctx.key()).await?
        };
        let set = replay(ctx.key(), &ops)?;
        ops.retain(|op| !set.rejected.iter().any(|entry| entry.id == op.id));
        let notified = announce(ctx, recipients, ops, &forgot, progress).await?;
        *wiped = self.shutdown_and_wipe(wipe.as_ref()).await?;
        Ok(EraseReport {
            notified,
            backup,
            wiped: *wiped,
        })
    }
}

async fn within_erase_window(clock: &dyn crate::peer::Clock, work: impl Future<Output = ()>) {
    let (expired, window) = tokio::sync::oneshot::channel();
    let at = clock
        .now()
        .get()
        .saturating_add(ERASE_WINDOW_MS)
        .min(crate::social::MAX_UNIX_MILLIS);
    let _cancel = clock
        .schedule(
            UnixMillis::new(at).expect("bounded erase deadline"),
            Box::new(move || {
                let _ = expired.send(());
            }),
        )
        .on_drop();
    tokio::select! {
        _ = work => {}
        _ = window => {}
    }
}

struct Retirement<'a> {
    ctx: &'a Arc<Context>,
    committed: bool,
}

impl Drop for Retirement<'_> {
    fn drop(&mut self) {
        if !self.ctx.announcing_retirement.swap(false, Ordering::AcqRel) {
            return;
        }
        if self.committed {
            self.ctx.freeze_retired();
        } else {
            // the store may have committed before the caller was cancelled or the reread failed.
            let ctx = Arc::clone(self.ctx);
            self.ctx.runtime.spawn(async move {
                let _gate = ctx.directory.gate.lock().await;
                match ctx.device_set(ctx.key()).await {
                    Ok(Some(set)) if set.retired => ctx.freeze_retired(),
                    Ok(_) => {}
                    Err(error) => ctx.finding("device_retirement_check_failed", error),
                }
            });
        }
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

/// sends `ops` to every recipient at once and stops waiting when the window closes. a relay
/// counts as sent only if it is in `forgot`.
async fn announce(
    ctx: &Arc<super::Context>,
    recipients: Vec<(PeerKey, EraseRecipient)>,
    ops: Vec<crate::devices::DeviceOp>,
    forgot: &[PeerKey],
    progress: Option<&(dyn Fn(&EraseNotice) + Send + Sync)>,
) -> Result<Vec<EraseNotice>, PeerError> {
    let mut sends = tokio::task::JoinSet::new();
    for (index, (peer, to)) in recipients.iter().cloned().enumerate() {
        let (ctx, ops) = (Arc::clone(ctx), ops.clone());
        let runtime = ctx.runtime.clone();
        let forgot = to != EraseRecipient::Relay || forgot.contains(&peer);
        sends.spawn_on(
            async move {
                let stream = match to {
                    EraseRecipient::Device => ctx.dial(&peer).await.ok(),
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

#[cfg(test)]
mod tests {
    #[cfg(feature = "test-utils")]
    use super::*;
    #[cfg(feature = "test-utils")]
    use crate::testing::peer::ManualClock;

    #[cfg(feature = "test-utils")]
    #[tokio::test]
    async fn erase_window_stops_waiting_for_an_unresponsive_hub() {
        let clock = ManualClock::default();
        let wait = within_erase_window(&clock, std::future::pending());
        tokio::pin!(wait);
        tokio::select! {
            biased;
            _ = &mut wait => panic!("erase window ended early"),
            _ = tokio::task::yield_now() => {}
        }
        clock.advance(ERASE_WINDOW_MS - 1).unwrap();
        tokio::select! {
            biased;
            _ = &mut wait => panic!("erase window ended early"),
            _ = tokio::task::yield_now() => {}
        }
        clock.advance(1).unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(1), wait)
            .await
            .expect("erase window did not finish");
        assert_eq!(clock.pending_count(), 0);
    }
}
