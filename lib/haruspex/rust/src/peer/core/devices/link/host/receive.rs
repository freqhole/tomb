use crate::{
    devices::{
        admit_device_ops, derive_device_set, device_op_id,
        link::{
            step_new_device, LinkEffect, LinkEvent, LinkFailure, NewDevicePhase, NewDeviceState,
        },
        DeviceOp, DeviceSet, DeviceStatus,
    },
    identity::PeerKey,
    peer::{PeerDeviceOptions, Stream},
    protocol::RegisteredMessage,
};

use super::{finished, until, wire, Inbound, LinkHostOptions, LinkHostResult, NewDeviceLink};
use std::{
    sync::{atomic::Ordering, Arc},
    time::Duration,
};
use tokio::sync::{mpsc, oneshot, watch};

const REFUSED: LinkEvent = LinkEvent::Abort {
    reason: LinkFailure::Refused,
};
const UNREACHABLE: LinkEvent = LinkEvent::Abort {
    reason: LinkFailure::Unreachable,
};
const TERMINAL_FLUSH_TIMEOUT: Duration = Duration::from_secs(2);

pub(super) async fn run(
    ports: Arc<LinkHostOptions>,
    updates: watch::Sender<NewDeviceState>,
    inbound: oneshot::Receiver<Inbound>,
    mut confirms: mpsc::Receiver<bool>,
    mut stopping: watch::Receiver<bool>,
    link: NewDeviceLink,
) {
    let clock = ports.clock.as_ref();
    let mut state = updates.borrow().clone();
    let expires_at = state.offer.expires_at;
    let (from, stream) = match until(clock, expires_at, &mut stopping, inbound).await {
        Ok(Ok(stream)) => stream,
        other => {
            let event = other.err().unwrap_or(REFUSED);
            updates.send_replace(step_new_device(state, &event, clock.now()).state);
            return;
        }
    };
    state = step_new_device(
        state,
        &LinkEvent::Hello {
            from: from.clone(),
            agreed: true,
        },
        clock.now(),
    )
    .state;
    if finished(&state) {
        updates.send_replace(state);
        return;
    }
    tracing::debug!(kind = "device-link", peer = ?from, "device link hello received");
    if let Some(hook) = &ports.on_link_request {
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            hook(from.clone(), clock.now())
        }));
    }
    updates.send_replace(state.clone());
    let stream_ref = stream.0.as_ref();
    let mut next = match until(
        clock,
        expires_at,
        &mut stopping,
        wire::hello(stream_ref, ports.signer.key(), true),
    )
    .await
    {
        Ok(Ok(())) => None,
        Ok(Err(_)) => Some(UNREACHABLE),
        Err(event) => Some(event),
    };
    let mut proposed = None;
    let mut committed_at = None;
    let mut installed_result = None;
    loop {
        let deadline = state.deadline.unwrap_or(expires_at);
        let event = match next.take() {
            Some(event) => event,
            None => until(
                clock,
                deadline,
                &mut stopping,
                incoming(stream_ref, &from, &mut confirms),
            )
            .await
            .unwrap_or_else(std::convert::identity),
        };
        let step = step_new_device(state, &event, committed_at.unwrap_or_else(|| clock.now()));
        state = step.state;
        for effect in step.effects {
            match effect {
                LinkEffect::Send(message) => {
                    // only a valid request proves the peer already knows the offer nonce.
                    if state.existing_key.is_none() {
                        continue;
                    }
                    let send = wire::send(stream_ref, message);
                    if finished(&state) {
                        // cancellation and the ceremony deadline must not cut off the final reply.
                        let failure = match tokio::time::timeout(TERMINAL_FLUSH_TIMEOUT, send).await
                        {
                            Ok(Ok(())) => None,
                            Ok(Err(error)) => {
                                tracing::debug!(%error, "could not send terminal link reply");
                                Some(LinkFailure::Unreachable)
                            }
                            Err(_) => {
                                tracing::debug!("terminal link reply timed out");
                                Some(LinkFailure::Timeout)
                            }
                        };
                        if let Some(reason) =
                            failure.filter(|_| state.phase == NewDevicePhase::Done)
                        {
                            state.phase = NewDevicePhase::Failed;
                            state.reason = Some(reason);
                        }
                    } else {
                        match until(clock, deadline, &mut stopping, send).await {
                            Ok(Ok(())) => (),
                            Ok(Err(_)) => next = Some(UNREACHABLE),
                            Err(event) => next = Some(event),
                        }
                        if next.is_some() {
                            break;
                        }
                    }
                }
                LinkEffect::SignAcceptance { statement } => {
                    next = Some(
                        match statement.bytes_for_signing().ok().and_then(|bytes| {
                            let accepted = ports.signer.sign(&bytes).ok()?;
                            proposed = Some(device_op_id(&bytes));
                            Some(accepted)
                        }) {
                            Some(accepted) => LinkEvent::Signed { accepted },
                            None => REFUSED,
                        },
                    );
                }
                LinkEffect::Install { ops, bundle } => {
                    let prepared = until(
                        clock,
                        deadline,
                        &mut stopping,
                        preflight(&ports, &state, proposed.as_deref(), ops),
                    )
                    .await;
                    next = Some(match prepared {
                        Ok(Ok(ops)) => {
                            let now = clock.now();
                            if now >= deadline {
                                LinkEvent::Tick
                            } else if link.sealed.swap(true, Ordering::AcqRel) {
                                REFUSED
                            } else {
                                // the decision to install wins over later cancel/expiry, even if an
                                // adapter yields. a canceled attempt never starts a store write.
                                committed_at = Some(now);
                                let identity = state.identity.as_ref().unwrap();
                                let mut devices =
                                    PeerDeviceOptions::new(identity.clone(), ports.ops.clone());
                                devices.limits = ports.limits;
                                let result = LinkHostResult { devices, bundle };
                                let installed = install(&ports, &result, &ops).await;
                                if installed.is_ok() {
                                    installed_result = Some(Arc::new(result));
                                }
                                super::super::checked(installed)
                            }
                        }
                        Ok(Err(reason)) => super::super::checked(Err(reason)),
                        Err(event) => event,
                    });
                }
                LinkEffect::ShowCode(_) | LinkEffect::Close => (),
                _ => unreachable!("unexpected new-device effect"),
            }
        }
        if finished(&state) {
            drop(stream);
            if state.phase == NewDevicePhase::Done {
                if let Some(result) = installed_result.take() {
                    let _ = link.result.set(result);
                }
            }
            updates.send_replace(state);
            return;
        }
        updates.send_replace(state.clone());
    }
}

async fn incoming(
    stream: &dyn Stream,
    from: &PeerKey,
    confirms: &mut mpsc::Receiver<bool>,
) -> LinkEvent {
    tokio::select! {
        ok = confirms.recv() => ok.map_or(REFUSED, |ok| LinkEvent::Confirm { ok }),
        frame = stream.next_frame() => {
            let Ok(Some(frame)) = frame else { return UNREACHABLE };
            match wire::decode(&frame) {
                Ok(RegisteredMessage::Registered(message)) => LinkEvent::Message {
                    from: from.clone(),
                    message: Box::new(message),
                },
                _ => LinkEvent::Abort { reason: LinkFailure::BadOffer },
            }
        }
    }
}

async fn preflight(
    ports: &LinkHostOptions,
    state: &NewDeviceState,
    proposed: Option<&str>,
    mut ops: Vec<DeviceOp>,
) -> Result<Vec<DeviceOp>, LinkFailure> {
    let identity = state.identity.as_ref().ok_or(LinkFailure::Unauthorized)?;
    let proposed = proposed.ok_or(LinkFailure::Unauthorized)?;
    let from = state.peer.as_ref().ok_or(LinkFailure::Unauthorized)?;
    let verified = |set: &DeviceSet| {
        !set.rejected.iter().any(|op| op.id == proposed)
            && !set.degraded.iter().any(|id| id == proposed)
            && [from, ports.signer.key()].iter().all(|key| {
                set.devices
                    .iter()
                    .any(|entry| &entry.key == *key && entry.status == DeviceStatus::Active)
            })
    };
    let set = derive_device_set(identity, &ops).map_err(|_| LinkFailure::Unauthorized)?;
    if !verified(&set) || !ops.iter().any(|op| op.id == proposed) {
        return Err(LinkFailure::Unauthorized);
    }
    ops.retain(|op| !set.rejected.iter().any(|rejected| op.id == rejected.id));
    let mut held = ports
        .ops
        .list(identity)
        .await
        .map_err(|_| LinkFailure::Refused)?;
    let admission =
        admit_device_ops(identity, &held, &ops, &ports.limits).map_err(|_| LinkFailure::Refused)?;
    if !admission.invalid.is_empty() || !admission.refused.is_empty() {
        return Err(LinkFailure::Unauthorized);
    }
    if !held.is_empty() {
        held.extend_from_slice(&ops);
        if !derive_device_set(identity, &held).is_ok_and(|set| verified(&set)) {
            return Err(LinkFailure::Unauthorized);
        }
    }
    Ok(ops)
}

async fn install(
    ports: &LinkHostOptions,
    linked: &LinkHostResult,
    ops: &[DeviceOp],
) -> Result<(), LinkFailure> {
    let devices = &linked.devices;
    let admission = devices
        .ops
        .add(&devices.identity, ops, &devices.limits)
        .await
        .map_err(|_| LinkFailure::Refused)?;
    if !admission.invalid.is_empty() || !admission.refused.is_empty() {
        return Err(LinkFailure::Unauthorized);
    }
    if let Some(import) = &ports.import_bundle {
        import
            .import(linked)
            .await
            .map_err(|_| LinkFailure::Refused)?;
    }
    Ok(())
}
