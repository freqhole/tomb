//! drives the existing-device link machine over the peer's ports. offer intake belongs to a host;
//! this module never installs a new identity. remove it without changing authority or the codec.

pub(in crate::peer) mod host;
pub(crate) mod wire;

use std::{future::Future, sync::Arc};

use async_trait::async_trait;
use tokio::sync::{mpsc, oneshot, watch};

use crate::{
    devices::{
        admit_device_ops, derive_device_set, device_op_id,
        link::{
            existing_device_state, link_code, parse_offer, step_existing_device,
            ExistingDevicePhase, ExistingDeviceState, LinkBundle, LinkEffect, LinkEvent,
            LinkFailure, LinkMessage, MAX_BUNDLE_BYTES, MAX_BUNDLE_EDGES, MAX_LINK_OPS,
        },
        DeviceOp, DeviceOpKind, DeviceOpStatement, DeviceStatus,
    },
    identity::{verify_signature, PeerKey},
    peer::{Clock, Stream},
    protocol::{CoreMessage, RegisteredMessage},
    social::UnixMillis,
};

use super::{status, Context, PeerCore, PeerError};

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error, serde::Serialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum DeviceLinkError {
    #[error("a device link is already running")]
    Busy,
    #[error("invalid device link offer")]
    BadOffer,
    #[error("the device link offer expired")]
    Expired,
    #[error("devices are not configured")]
    NotConfigured,
}

#[async_trait]
pub trait DeviceLinkApproval: Send + Sync {
    async fn approve(&self, link: &ExistingDeviceState, words: [&'static str; 4]) -> bool;
}

#[derive(Clone)]
pub struct PeerDeviceLink {
    id: String,
    state: watch::Receiver<ExistingDeviceState>,
    events: mpsc::Sender<LinkEvent>,
    stop: watch::Sender<bool>,
}

impl PeerDeviceLink {
    pub fn state(&self) -> ExistingDeviceState {
        self.state.borrow().clone()
    }

    pub fn subscribe(&self) -> watch::Receiver<ExistingDeviceState> {
        self.state.clone()
    }

    pub fn confirm(&self, ok: bool) -> bool {
        let state = self.state.borrow();
        state.phase == ExistingDevicePhase::ComparingCode
            && state.local.is_none()
            && self.events.try_send(LinkEvent::Confirm { ok }).is_ok()
    }

    pub fn cancel(&self) {
        self.stop.send_replace(true);
    }

    pub(in crate::peer) fn id(&self) -> &str {
        &self.id
    }
}

impl PeerCore {
    pub fn device_link(&self) -> Option<PeerDeviceLink> {
        self.inner.link.lock().unwrap().clone()
    }

    pub fn link_new_device(
        &self,
        offer_text: &str,
        approval: Option<Arc<dyn DeviceLinkApproval>>,
    ) -> Result<PeerDeviceLink, DeviceLinkError> {
        let ctx = &self.inner;
        if ctx.options.devices.is_none() {
            return Err(DeviceLinkError::NotConfigured);
        }
        let mut current = ctx.link.lock().unwrap();
        if current
            .as_ref()
            .is_some_and(|link| !finished(&link.state()))
        {
            return Err(DeviceLinkError::Busy);
        }
        let offer =
            parse_offer(offer_text, ctx.options.clock.now()).map_err(|reason| match reason {
                LinkFailure::Expired => DeviceLinkError::Expired,
                _ => DeviceLinkError::BadOffer,
            })?;
        let initial =
            existing_device_state(offer, ctx.key().clone(), ctx.options.signer.key().clone());
        let (state_tx, state) = watch::channel(initial);
        let (events, rx) = mpsc::channel(8);
        let (stop, stopping) = watch::channel(false);
        let link = PeerDeviceLink {
            id: ctx.options.ids.next("device-link"),
            state,
            events,
            stop,
        };
        *current = Some(link.clone());
        ctx.runtime
            .spawn(run(ctx.clone(), approval, state_tx, rx, stopping));
        Ok(link)
    }
}

fn finished(state: &ExistingDeviceState) -> bool {
    matches!(
        state.phase,
        ExistingDevicePhase::Done | ExistingDevicePhase::Failed
    )
}

pub(crate) fn words(state: &ExistingDeviceState) -> Option<[&'static str; 4]> {
    (state.phase == ExistingDevicePhase::ComparingCode).then(|| {
        link_code(
            &state.offer.nonce,
            state.existing_key.as_ref().unwrap(),
            &state.offer.key,
        )
    })
}

struct Connected(Box<dyn Stream>);

impl Drop for Connected {
    fn drop(&mut self) {
        self.0.close();
    }
}

struct Driver<'a> {
    ctx: &'a Context,
    approval: Option<Arc<dyn DeviceLinkApproval>>,
    stream: Option<Connected>,
    history: Vec<DeviceOp>,
    statement: Option<DeviceOpStatement>,
    bundle: Option<LinkBundle>,
    added: Option<DeviceOp>,
}

fn checked(result: Result<(), LinkFailure>) -> LinkEvent {
    LinkEvent::Checked {
        ok: result.is_ok(),
        reason: result.err(),
    }
}

fn json_object(
    value: impl serde::Serialize,
) -> Result<serde_json::Map<String, serde_json::Value>, LinkFailure> {
    match serde_json::to_value(value) {
        Ok(serde_json::Value::Object(fields)) => Ok(fields),
        _ => Err(LinkFailure::Refused),
    }
}

// the clock bounds both a stalled handshake and a gate that never responds.
async fn until<T>(
    clock: &dyn Clock,
    at: UnixMillis,
    stopping: &mut watch::Receiver<bool>,
    future: impl Future<Output = T>,
) -> Result<T, LinkEvent> {
    if clock.now() >= at {
        return Err(LinkEvent::Tick);
    }
    let (due, timer) = oneshot::channel();
    let cancel = clock.schedule(
        at,
        Box::new(move || {
            let _ = due.send(());
        }),
    );
    let result = tokio::select! {
        biased;
        _ = stopping.wait_for(|&stop| stop) => Err(LinkEvent::Abort { reason: LinkFailure::Refused }),
        _ = timer => Err(LinkEvent::Tick),
        answer = future => Ok(answer),
    };
    cancel.cancel();
    result
}

async fn run(
    ctx: Arc<Context>,
    approval: Option<Arc<dyn DeviceLinkApproval>>,
    updates: watch::Sender<ExistingDeviceState>,
    mut events: mpsc::Receiver<LinkEvent>,
    mut stopping: watch::Receiver<bool>,
) {
    let _change = ctx.changed_on_return();
    let clock = ctx.options.clock.as_ref();
    let mut driver = Driver {
        ctx: &ctx,
        approval,
        stream: None,
        history: vec![],
        statement: None,
        bundle: None,
        added: None,
    };
    let mut state = updates.borrow().clone();
    let mut event = LinkEvent::Start;
    loop {
        let step = step_existing_device(state, &event, clock.now());
        state = step.state;
        let deadline = state.deadline.unwrap_or(state.offer.expires_at);
        let mut next = None;
        for effect in step.effects {
            let result = if finished(&state) {
                Ok(driver.effect(&state, effect).await)
            } else {
                until(
                    clock,
                    deadline,
                    &mut stopping,
                    driver.effect(&state, effect),
                )
                .await
            };
            match result {
                Ok(Ok(answer)) => next = answer.or(next),
                Err(event) => {
                    next = Some(event);
                    break;
                }
                Ok(Err(error)) => {
                    ctx.finding("device_link_failed", error);
                    if finished(&state) {
                        state.phase = ExistingDevicePhase::Failed;
                        state.reason = Some(LinkFailure::Refused);
                    }
                    next = Some(LinkEvent::Abort {
                        reason: LinkFailure::Unreachable,
                    });
                    break;
                }
            }
        }
        updates.send_replace(state.clone());
        ctx.changed();
        if finished(&state) {
            return;
        }
        event = match next {
            Some(next) => next,
            None => until(
                clock,
                deadline,
                &mut stopping,
                driver.wait(&state, &mut events),
            )
            .await
            .unwrap_or_else(std::convert::identity),
        };
    }
}

impl Driver<'_> {
    async fn wait(
        &self,
        state: &ExistingDeviceState,
        events: &mut mpsc::Receiver<LinkEvent>,
    ) -> LinkEvent {
        let incoming = async {
            let Some(stream) = &self.stream else {
                return LinkEvent::Unreachable;
            };
            match stream.0.next_frame().await {
                Ok(Some(frame)) => match wire::decode(&frame) {
                    Ok(RegisteredMessage::Registered(message)) => LinkEvent::Message {
                        from: state.offer.key.clone(),
                        message: Box::new(message),
                    },
                    _ => LinkEvent::Abort {
                        reason: LinkFailure::BadOffer,
                    },
                },
                _ => LinkEvent::Abort {
                    reason: LinkFailure::Unreachable,
                },
            }
        };
        tokio::select! {
            event = events.recv() => event.unwrap_or(LinkEvent::Abort { reason: LinkFailure::Refused }),
            event = incoming => event,
        }
    }

    async fn check(&mut self, state: &ExistingDeviceState) -> Result<(), LinkFailure> {
        let ctx = self.ctx;
        let identity = ctx.key();
        let signer = ctx.options.signer.key();
        let refused = |_| LinkFailure::Refused;
        ctx.ensure_hydrated().await.map_err(refused)?;
        let options = ctx.options.devices.as_ref().unwrap();
        self.history = options
            .ops
            .list(identity)
            .await
            .map_err(|_| LinkFailure::Refused)?;
        let set =
            derive_device_set(identity, &self.history).map_err(|_| LinkFailure::Unauthorized)?;
        if status(&set, signer) != Some(DeviceStatus::Active) {
            return Err(LinkFailure::Unauthorized);
        }
        if status(&set, &state.offer.key).is_some() {
            return Err(LinkFailure::Refused);
        }
        let state_guard = ctx.state.lock().await;
        let snapshot = ctx
            .read(ctx.scope(state_guard.known.iter()))
            .await
            .map_err(refused)?;
        let profile = ctx.own_profile().await.map_err(refused)?;
        let mut tx = ctx
            .options
            .store
            .begin()
            .await
            .map_err(|_| LinkFailure::Refused)?;
        let mut settings = super::super::settings::load_values(tx.as_mut())
            .await
            .map_err(refused)?;
        settings.remove("relays");
        let bundle = LinkBundle {
            profile: Some(json_object(profile.card)?),
            profile_status: profile.status,
            friend_edges: snapshot
                .edges
                .into_iter()
                .map(json_object)
                .collect::<Result<_, _>>()?,
            settings: Some(settings),
        };
        if self.history.len() >= MAX_LINK_OPS
            || bundle.friend_edges.len() > MAX_BUNDLE_EDGES
            || serde_json::to_vec(&bundle)
                .map_err(|_| LinkFailure::Refused)?
                .len()
                > MAX_BUNDLE_BYTES
        {
            return Err(LinkFailure::TooLarge);
        }
        self.bundle = Some(bundle);
        self.statement = Some(DeviceOpStatement::key_change(
            identity,
            signer,
            &state.offer.key,
            set.heads,
            ctx.options.clock.now(),
            DeviceOpKind::AddKey,
        ));
        Ok(())
    }

    async fn effect(
        &mut self,
        state: &ExistingDeviceState,
        effect: LinkEffect,
    ) -> Result<Option<LinkEvent>, PeerError> {
        let ctx = self.ctx;
        let identity = ctx.key();
        let options = ctx.options.devices.as_ref().unwrap();
        let signer = ctx.options.signer.as_ref();
        let nonce = &state.offer.nonce;
        let answer = match effect {
            LinkEffect::Check => Some(checked(self.check(state).await)),
            LinkEffect::Dial => {
                let Ok(stream) = ctx.options.transport.dial(&state.offer.key).await else {
                    return Ok(Some(LinkEvent::Unreachable));
                };
                let stream = Connected(stream);
                wire::hello(stream.0.as_ref(), signer.key(), false).await?;
                let Some(frame) = stream.0.next_frame().await? else {
                    return Ok(Some(LinkEvent::Unreachable));
                };
                let agreed = matches!(wire::decode(&frame)?,
                    RegisteredMessage::Core(CoreMessage::HelloOk { node_id, capabilities, .. })
                        if PeerKey::parse(&node_id).ok().as_ref() == Some(&state.offer.key) && wire::agrees(&capabilities));
                self.stream = Some(stream);
                Some(LinkEvent::Connected { agreed })
            }
            LinkEffect::AskGate => Some(LinkEvent::Gate {
                allowed: match &self.approval {
                    Some(gate) => {
                        gate.approve(state, link_code(nonce, signer.key(), &state.offer.key))
                            .await
                    }
                    None => true,
                },
            }),
            LinkEffect::Send(message) => {
                self.send(message).await?;
                None
            }
            LinkEffect::SendAdd => {
                self.send(LinkMessage::Add {
                    v: 1,
                    nonce: nonce.clone(),
                    statement: self.statement.clone().unwrap(),
                })
                .await?;
                None
            }
            LinkEffect::VerifyAcceptance { accepted } => {
                let statement = self.statement.clone().unwrap();
                let bytes = statement.bytes_for_signing()?;
                if !verify_signature(&state.offer.key, &bytes, &accepted) {
                    return Ok(Some(checked(Err(LinkFailure::BadOffer))));
                }
                let op = DeviceOp {
                    id: device_op_id(&bytes),
                    signature: signer.sign(&bytes)?,
                    statement,
                    accepted: Some(accepted),
                };
                self.history = options.ops.list(identity).await?;
                let admission = admit_device_ops(
                    identity,
                    &self.history,
                    std::slice::from_ref(&op),
                    &options.limits,
                )?;
                if admission.accepted.is_empty() {
                    return Ok(Some(checked(Err(if admission.refused.is_empty() {
                        LinkFailure::BadOffer
                    } else {
                        LinkFailure::TooLarge
                    }))));
                }
                self.history.push(op.clone());
                let set = derive_device_set(identity, &self.history)?;
                if status(&set, &state.offer.key) != Some(DeviceStatus::Active)
                    || status(&set, signer.key()) != Some(DeviceStatus::Active)
                {
                    return Ok(Some(checked(Err(LinkFailure::BadOffer))));
                }
                self.added = Some(op);
                Some(checked(Ok(())))
            }
            LinkEffect::SendDone => {
                let ops = std::mem::take(&mut self.history);
                let bundle = self.bundle.take().unwrap();
                self.send(LinkMessage::Done {
                    v: 1,
                    nonce: nonce.clone(),
                    ops,
                    bundle,
                })
                .await?;
                None
            }
            LinkEffect::Commit => {
                let guard = ctx.directory.gate.lock().await;
                let op = self.added.take().unwrap();
                let mut history = options.ops.list(identity).await?;
                history.push(op.clone());
                let set = derive_device_set(identity, &history)?;
                if status(&set, &state.offer.key) != Some(DeviceStatus::Active)
                    || status(&set, signer.key()) != Some(DeviceStatus::Active)
                    || !ctx.keep_authority(identity, &[op]).await?
                {
                    return Err(PeerError::Invalid("linked device operation was refused"));
                }
                drop(guard);
                drop(self.stream.take());
                if let Err(error) = ctx.publish_device_change().await {
                    ctx.finding("device_ops_send_failed", error);
                }
                if let Err(error) = ctx.refresh_sync().await {
                    ctx.finding("device_sync_failed", error);
                }
                None
            }
            LinkEffect::Close => {
                drop(self.stream.take());
                None
            }
            LinkEffect::ShowCode(_) => None,
            _ => return Err(PeerError::Invalid("unexpected existing device link effect")),
        };
        Ok(answer)
    }

    async fn send(&self, message: LinkMessage) -> Result<(), PeerError> {
        let stream = self
            .stream
            .as_ref()
            .ok_or(PeerError::Invalid("device link has no stream"))?;
        wire::send(stream.0.as_ref(), message).await
    }
}
