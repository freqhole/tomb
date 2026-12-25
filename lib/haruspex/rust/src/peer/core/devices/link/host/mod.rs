//! owns transport intake while a device has a key but no identity. the port is `LinkHost` and
//! its offer controls; it never depends on transport or store adapters. omit it to disable joining.

mod receive;
#[cfg(all(test, feature = "test-utils"))]
mod tests;

use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex, OnceLock,
};

use async_trait::async_trait;
use tokio::{
    runtime::Handle,
    sync::{mpsc, oneshot, watch},
};

use crate::{
    devices::{
        link::{
            encode_offer, link_code, new_device_state, step_new_device, LinkBundle, LinkEvent,
            LinkFailure, LinkOffer, NewDevicePhase, NewDeviceState,
        },
        DeviceLimits, DeviceOpStore,
    },
    error::StoreError,
    identity::{signing::base64url_encode, PeerKey},
    peer::{
        core::reachability::Budget, Cancel, Clock, IdSource, PeerCore, PeerDeviceOptions,
        PeerError, PeerFinding, PeerOptions, PeerSigner, Transport,
    },
    protocol::{CoreMessage, RegisteredMessage},
    social::{SenderProfile, SocialStore, UnixMillis, MAX_UNIX_MILLIS},
};

use super::{until, wire, Connected};

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[non_exhaustive]
pub enum LinkHostError {
    #[error("link host requires a Tokio runtime")]
    NoRuntime,
    #[error("link host signer and transport keys do not match")]
    KeyMismatch,
    #[error("link host already has an offer or a linked identity")]
    Busy,
    #[error("link host is stopped")]
    Stopped,
    #[error("invalid device link offer")]
    BadOffer,
    #[error("no completed device link")]
    NotCompleted,
    #[error("device link failed: {0:?}")]
    Failed(LinkFailure),
}

#[non_exhaustive]
pub struct LinkHostOptions {
    pub transport: Arc<dyn Transport>,
    pub signer: Arc<dyn PeerSigner>,
    pub clock: Arc<dyn Clock>,
    /// the host must be the only writer during intake. use a staging store if bundle import can
    /// fail or an app needs to promote the entire material atomically.
    pub ops: Arc<dyn DeviceOpStore>,
    pub limits: DeviceLimits,
    pub import_bundle: Option<Arc<dyn LinkBundleImport>>,
    /// observes a hello accepted by the one-use offer gate.
    pub on_link_request: Option<LinkRequestHook>,
}

pub type LinkRequestHook = Arc<dyn Fn(PeerKey, crate::social::UnixMillis) + Send + Sync>;

impl LinkHostOptions {
    pub fn new(
        transport: Arc<dyn Transport>,
        signer: Arc<dyn PeerSigner>,
        clock: Arc<dyn Clock>,
        ops: Arc<dyn DeviceOpStore>,
    ) -> Self {
        Self {
            transport,
            signer,
            clock,
            ops,
            limits: DeviceLimits::default(),
            import_bundle: None,
            on_link_request: None,
        }
    }
}

#[async_trait]
pub trait LinkBundleImport: Send + Sync {
    /// runs after verified ops have been stored and before acknowledging the link.
    async fn import(&self, linked: &LinkHostResult) -> Result<(), StoreError>;
}

#[non_exhaustive]
pub struct LinkHostResult {
    pub devices: PeerDeviceOptions,
    pub bundle: LinkBundle,
}

#[non_exhaustive]
pub struct LinkOfferOptions {
    pub ttl_ms: i64,
    pub dial: Vec<String>,
}

impl Default for LinkOfferOptions {
    fn default() -> Self {
        Self {
            ttl_ms: 300_000,
            dial: Vec::new(),
        }
    }
}

#[derive(Clone)]
pub struct NewDeviceLink {
    state: watch::Receiver<NewDeviceState>,
    confirm: mpsc::Sender<bool>,
    stop: watch::Sender<bool>,
    sealed: Arc<AtomicBool>,
    result: Arc<OnceLock<Arc<LinkHostResult>>>,
    clock: Arc<dyn Clock>,
}

impl NewDeviceLink {
    pub fn state(&self) -> NewDeviceState {
        let state = self.state.borrow().clone();
        if state.phase == NewDevicePhase::ShowingOffer {
            step_new_device(state, &LinkEvent::Tick, self.clock.now()).state
        } else {
            state
        }
    }

    pub fn subscribe(&self) -> watch::Receiver<NewDeviceState> {
        self.state.clone()
    }

    pub fn words(&self) -> Option<[&'static str; 4]> {
        let state = self.state();
        (state.phase == NewDevicePhase::ComparingCode).then(|| {
            link_code(
                &state.offer.nonce,
                state.existing_key.as_ref().unwrap(),
                &state.offer.key,
            )
        })
    }

    pub fn confirm(&self, ok: bool) -> bool {
        let state = self.state.borrow();
        state.phase == NewDevicePhase::ComparingCode
            && state.local.is_none()
            && self.confirm.try_send(ok).is_ok()
    }

    /// returns false once verified installation starts or the link has already ended.
    pub fn cancel(&self) -> bool {
        if finished(&self.state()) || self.sealed.swap(true, Ordering::AcqRel) {
            return false;
        }
        self.stop.send_replace(true);
        true
    }

    pub async fn wait_for_result(&self) -> Result<Arc<LinkHostResult>, LinkHostError> {
        let mut state = self.subscribe();
        let state = state
            .wait_for(finished)
            .await
            .map_err(|_| LinkHostError::NotCompleted)?;
        self.result.get().cloned().ok_or_else(|| {
            state
                .reason
                .map_or(LinkHostError::NotCompleted, LinkHostError::Failed)
        })
    }
}

type Inbound = (PeerKey, Connected);

struct Offer {
    link: NewDeviceLink,
    accept: Option<oneshot::Sender<Inbound>>,
}

struct Intake {
    options: Arc<LinkHostOptions>,
    offer: Mutex<Option<Offer>>,
    budget: Mutex<Budget>,
    hello_budget: Mutex<Budget>,
    stopped: watch::Sender<bool>,
}

pub struct LinkHost {
    intake: Arc<Intake>,
    subscription: Option<Cancel>,
    runtime: Handle,
}

impl LinkHost {
    pub fn open(options: LinkHostOptions) -> Result<Self, LinkHostError> {
        if options.signer.key() != options.transport.self_key() {
            return Err(LinkHostError::KeyMismatch);
        }
        let runtime = Handle::try_current().map_err(|_| LinkHostError::NoRuntime)?;
        let intake = Arc::new(Intake {
            options: Arc::new(options),
            offer: Mutex::default(),
            budget: Mutex::default(),
            hello_budget: Mutex::default(),
            stopped: watch::Sender::new(false),
        });
        let weak = Arc::downgrade(&intake);
        let subscription = intake
            .options
            .transport
            .on_stream(Arc::new(move |from, stream| {
                let intake = weak.upgrade();
                Box::pin(async move {
                    let stream = Connected(stream);
                    if let Some(intake) = intake {
                        intake.receive(from, stream).await;
                    }
                    Ok(())
                })
            }));
        Ok(Self {
            intake,
            subscription: Some(subscription),
            runtime,
        })
    }

    /// opens a single-use window for a transport-bound link hello; the handle exposes its expiry.
    pub fn open_offer(
        &self,
        options: LinkOfferOptions,
    ) -> Result<(String, NewDeviceLink), LinkHostError> {
        self.open_with_nonce(options, rand::random())
    }

    fn open_with_nonce(
        &self,
        options: LinkOfferOptions,
        nonce: [u8; 16],
    ) -> Result<(String, NewDeviceLink), LinkHostError> {
        if self.subscription.is_none() {
            return Err(LinkHostError::Stopped);
        }
        let mut current = self.intake.offer.lock().unwrap();
        if current
            .as_ref()
            .is_some_and(|offer| offer.link.state().phase != NewDevicePhase::Failed)
        {
            return Err(LinkHostError::Busy);
        }
        let now = self.intake.options.clock.now().get();
        let expires_at = now
            .checked_add(options.ttl_ms)
            .filter(|&at| at > now)
            .and_then(|at| UnixMillis::new(at).ok())
            .ok_or(LinkHostError::BadOffer)?;
        let offer = LinkOffer {
            v: 1,
            key: self.intake.options.signer.key().clone(),
            nonce: base64url_encode(&nonce),
            expires_at,
            dial: options.dial,
        };
        let text = encode_offer(&offer).map_err(|_| LinkHostError::BadOffer)?;
        let (updates, state) = watch::channel(new_device_state(offer));
        let (confirm, confirms) = mpsc::channel(1);
        let (stop, stopping) = watch::channel(false);
        let link = NewDeviceLink {
            state,
            confirm,
            stop,
            sealed: Arc::default(),
            result: Arc::default(),
            clock: self.intake.options.clock.clone(),
        };
        let (accept, inbound) = oneshot::channel();
        *current = Some(Offer {
            link: link.clone(),
            accept: Some(accept),
        });
        self.runtime.spawn(receive::run(
            self.intake.options.clone(),
            updates,
            inbound,
            confirms,
            stopping,
            link.clone(),
        ));
        Ok((text, link))
    }

    pub fn current(&self) -> Option<NewDeviceLink> {
        self.intake
            .offer
            .lock()
            .unwrap()
            .as_ref()
            .map(|offer| offer.link.clone())
    }

    pub fn result(&self) -> Option<Arc<LinkHostResult>> {
        let link = self.current()?;
        let done = link.state.borrow().phase == NewDevicePhase::Done;
        done.then(|| link.result.get().cloned()).flatten()
    }

    pub fn finding(&self) -> Option<PeerFinding> {
        self.intake.budget.lock().unwrap().summary()
    }

    pub fn stop(&mut self) {
        self.intake.stopped.send_replace(true);
        if let Some(subscription) = self.subscription.take() {
            subscription.cancel();
        }
        if let Some(link) = self.current() {
            link.cancel();
        }
    }
}

impl Drop for LinkHost {
    fn drop(&mut self) {
        self.stop();
    }
}

impl Intake {
    async fn receive(&self, from: PeerKey, stream: Connected) {
        let now = self.options.clock.now().get();
        let mut stopping = self.stopped.subscribe();
        if *stopping.borrow() {
            return;
        }
        if !self.budget.lock().unwrap().allow(&from, now) {
            self.budget
                .lock()
                .unwrap()
                .drop_frame("link_host_over_budget");
            return;
        }
        let deadline = UnixMillis::new((now + 30_000).min(MAX_UNIX_MILLIS)).unwrap();
        let frame = until(
            self.options.clock.as_ref(),
            deadline,
            &mut stopping,
            stream.0.next_frame(),
        )
        .await;
        if !matches!(
            frame,
            Ok(Ok(Some(frame))) if frame.len() <= 4 * 1024 && matches!(
                wire::decode(&frame),
                Ok(RegisteredMessage::Core(CoreMessage::Hello { capabilities, node_id, .. }))
                    if wire::agrees(&capabilities) && PeerKey::parse(&node_id).ok().as_ref() == Some(&from)
            )
        ) {
            self.budget
                .lock()
                .unwrap()
                .drop_frame("link_host_not_link_hello");
            return;
        }
        if !self.hello_budget.lock().unwrap().allow_with_limits(
            &from,
            self.options.clock.now().get(),
            3,
            30,
        ) {
            self.budget
                .lock()
                .unwrap()
                .drop_frame("link_host_over_budget");
            return;
        }
        let mut current = self.offer.lock().unwrap();
        if !*stopping.borrow() {
            if let Some(offer) = current.as_mut().filter(|offer| {
                !offer.link.sealed.load(Ordering::Acquire)
                    && offer.link.state().phase == NewDevicePhase::ShowingOffer
            }) {
                if let Some(accept) = offer.accept.take() {
                    let _ = accept.send((from, stream));
                    return;
                }
            }
        }
        self.budget
            .lock()
            .unwrap()
            .drop_frame("link_host_no_open_offer");
    }
}

fn finished(state: &NewDeviceState) -> bool {
    matches!(state.phase, NewDevicePhase::Done | NewDevicePhase::Failed)
}

impl PeerCore {
    /// assembles the peer using the linked identity and the host's existing ports. configure app
    /// options such as relay and device sync before the host relinquishes the listener.
    pub async fn open_from_link(
        host: &mut LinkHost,
        profile: SenderProfile,
        store: Arc<dyn SocialStore>,
        ids: Arc<dyn IdSource>,
        configure: impl FnOnce(&mut PeerOptions),
    ) -> Result<Self, PeerError> {
        if host.subscription.is_none() {
            return Err(LinkHostError::Stopped.into());
        }
        let result = host
            .current()
            .ok_or(LinkHostError::NotCompleted)?
            .wait_for_result()
            .await?;
        let ports = &host.intake.options;
        let mut options = PeerOptions::new(
            profile,
            store,
            ports.transport.clone(),
            ports.signer.clone(),
            ports.clock.clone(),
            ids,
        );
        options.devices = Some(result.devices.clone());
        configure(&mut options);
        if !Arc::ptr_eq(&options.transport, &ports.transport)
            || !Arc::ptr_eq(&options.signer, &ports.signer)
            || !Arc::ptr_eq(&options.clock, &ports.clock)
            || !options.devices.as_ref().is_some_and(|devices| {
                devices.identity == result.devices.identity
                    && Arc::ptr_eq(&devices.ops, &result.devices.ops)
                    && devices.limits == result.devices.limits
            })
        {
            return Err(PeerError::Invalid(
                "peer options changed the linked ports or identity",
            ));
        }
        Handle::try_current().map_err(|_| LinkHostError::NoRuntime)?;
        host.stop();
        Self::open(options)
    }
}
