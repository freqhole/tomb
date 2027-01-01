//! direct app data: an app sends a small json body to the same app on another peer over the
//! authenticated connection, and its subscribers receive `{ app, from, body }`. `from` is the
//! identity the transport authenticated for the stream, never a field of the frame. the core
//! checks admission for the app, but the app still authorizes whatever operation the body names.
//! delivery is direct only: no queue and no relay, so an app decides on retry.
//!
//! the frame is the existing app-extension shape `{ "type": "<app>:data", "v": 1, "body": ... }`;
//! the app id in it is a namespace, not an identity. a frame for an app with no subscriber here
//! is dropped and counted, never an error to the sender. other app-extension types stay ignored.

use std::{
    collections::{BTreeMap, HashMap},
    panic::{catch_unwind, AssertUnwindSafe},
    sync::{
        atomic::{AtomicU64, Ordering::Relaxed},
        Arc, Mutex,
    },
};

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};

use zod_gen_derive::ZodSchema;

use crate::{
    acl::{Resource, Role},
    error::StoreError,
    identity::PeerKey,
    inbox::read_model::PeerEvent,
    peer::CancelOnDrop,
};

use super::{
    super::{frame::WireMessage, reachability::Budget, Cancel, Context, PeerCore, PeerError},
    ScopedError, ScopedPeer,
};

/// the largest app data frame, checked before it is decoded; the `haruspex:app` relay item cap.
pub const APP_DATA_MAX_BYTES: usize = 64 * 1024;
/// app data frames one sender identity may deliver per minute, over all its devices and apps.
pub const APP_DATA_PER_SENDER_PER_MINUTE: usize = 10;
/// live subscribers one app may hold on this peer.
pub const APP_DATA_SUBSCRIBERS_PER_APP: usize = 8;

const SUFFIX: &str = ":data";
const VERSION: u64 = 1;
const APP_ID_MAX_CHARS: usize = 64;

/// one app data frame as its subscribers see it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[non_exhaustive]
pub struct AppData {
    pub app: String,
    /// the transport-authenticated sender identity.
    pub from: PeerKey,
    pub body: Value,
}

/// how a direct send ended: handed to a live stream of the recipient, no device of the recipient
/// could be reached, or refused before anything was sent (e.g. an invalid frame or no live grant
/// for the recipient of a hosted app).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ZodSchema)]
pub enum AppSend {
    #[serde(rename = "delivered")]
    Delivered,
    #[serde(rename = "unreachable")]
    Unreachable,
    #[serde(rename = "refused")]
    Refused,
}

pub type AppDataListener = Arc<dyn Fn(&AppData) + Send + Sync>;

type Subscribers = Arc<Mutex<HashMap<String, BTreeMap<u64, AppDataListener>>>>;

#[derive(Default)]
pub(in crate::peer::core) struct AppDataState {
    next: AtomicU64,
    subscribers: Subscribers,
    senders: Mutex<Budget>,
    forwarded: Mutex<HashMap<String, Cancel>>,
}

/// the app an app data frame type addresses; reserved and malformed namespaces address none.
pub(in crate::peer::core) fn addressed(kind: &str) -> Option<&str> {
    kind.strip_suffix(SUFFIX).filter(|app| valid_app(app))
}

fn valid_app(app: &str) -> bool {
    !app.is_empty()
        && app.chars().take(APP_ID_MAX_CHARS + 1).count() <= APP_ID_MAX_CHARS
        && !app.contains(':')
        && app != "haruspex"
        && !app.starts_with("haruspex.")
}

/// decodes an app data frame; another version or a missing body is ignored like any unknown
/// extension frame. fields other than `body` are never read, so a `from` in it has no effect.
pub(in crate::peer::core) fn decode(app: &str, mut value: Value) -> WireMessage {
    match (value["v"].as_u64(), value.get_mut("body")) {
        (Some(VERSION), Some(body)) => WireMessage::App {
            app: app.to_owned(),
            body: body.take(),
        },
        _ => WireMessage::Other,
    }
}

impl ScopedPeer<'_> {
    /// sends `body` to this app on every active device of `to`, directly.
    pub async fn send(&self, to: &PeerKey, body: Value) -> AppSend {
        self.core.inner.send_app_data(&self.app.app, to, body).await
    }

    /// serializes before sending; a codec error sends nothing.
    pub async fn send_json<T: Serialize + ?Sized>(
        &self,
        to: &PeerKey,
        body: &T,
    ) -> Result<AppSend, serde_json::Error> {
        Ok(self.send(to, serde_json::to_value(body)?).await)
    }

    /// `listener` receives each app data frame for this app; cancel to stop.
    pub fn subscribe(&self, listener: AppDataListener) -> Result<Cancel, ScopedError> {
        subscribe(&self.core.inner.app_data, &self.app.app, listener)
    }

    /// decodes the body while retaining the authenticated envelope even on codec errors.
    /// cancellation does not recall callbacks already in flight.
    pub fn subscribe_json<T: DeserializeOwned>(
        &self,
        listener: impl Fn(&AppData, Result<T, serde_json::Error>) + Send + Sync + 'static,
    ) -> Result<CancelOnDrop, ScopedError> {
        self.subscribe(Arc::new(move |data| {
            listener(data, serde_json::from_value(data.body.clone()));
        }))
        .map(Cancel::on_drop)
    }
}

fn subscribe(
    state: &AppDataState,
    app: &str,
    listener: AppDataListener,
) -> Result<Cancel, ScopedError> {
    if !valid_app(app) {
        return Err(ScopedError::Failure {
            reason: "invalid_app",
        });
    }
    let id = state.next.fetch_add(1, Relaxed);
    let mut subscribers = state.subscribers.lock().unwrap();
    let listeners = subscribers.entry(app.to_owned()).or_default();
    if listeners.len() >= APP_DATA_SUBSCRIBERS_PER_APP {
        return Err(ScopedError::Failure {
            reason: "limit_reached",
        });
    }
    listeners.insert(id, listener);
    let subscribers = Arc::downgrade(&state.subscribers);
    let app = app.to_owned();
    Ok(Cancel::new(move || {
        if let Some(subscribers) = subscribers.upgrade() {
            let mut subscribers = subscribers.lock().unwrap();
            if let Some(listeners) = subscribers.get_mut(&app) {
                listeners.remove(&id);
                if listeners.is_empty() {
                    subscribers.remove(&app);
                }
            }
        }
    }))
}

impl PeerCore {
    /// the bridge's subscription for `app`: while on, each frame for it is also emitted as the
    /// peer event `app.data`. it holds one of the app's subscriber places.
    pub(crate) fn forward_app_data(&self, app: &str, on: bool) -> Result<(), ScopedError> {
        let ctx = &self.inner;
        let mut forwarded = ctx.app_data.forwarded.lock().unwrap();
        if !on {
            if let Some(cancel) = forwarded.remove(app) {
                cancel.cancel();
            }
            return Ok(());
        }
        if forwarded.contains_key(app) {
            return Ok(());
        }
        let weak = ctx.weak.clone();
        let cancel = subscribe(
            &ctx.app_data,
            app,
            Arc::new(move |data| {
                if let Some(ctx) = weak.upgrade() {
                    ctx.inbox_events
                        .emit(PeerEvent::AppData { item: data.clone() });
                }
            }),
        )?;
        forwarded.insert(app.to_owned(), cancel);
        Ok(())
    }
}

enum HostedAdmission {
    NotHosted,
    NoGrant,
    Admitted,
    Refused,
}

impl Context {
    async fn joined_with(&self, app: &str, authority: &PeerKey) -> Result<bool, PeerError> {
        super::joined_apps::contains(self.options.store.as_ref(), authority, app).await
    }

    async fn hosted_app_admission(
        &self,
        app: &str,
        peer: Option<&PeerKey>,
        sibling: bool,
    ) -> Result<HostedAdmission, PeerError> {
        use HostedAdmission::*;
        let Some(host) = &self.options.resource_host else {
            return Ok(NotHosted);
        };
        let resource = Resource::app(app);
        match host.policy(&resource).await {
            Ok(_) => {}
            Err(StoreError::NotFound) => return Ok(NotHosted),
            Err(error) => return Err(error.into()),
        }
        if sibling {
            return Ok(Admitted);
        }
        let Some(peer) = peer else {
            return Ok(NoGrant);
        };
        match host.standing(&resource, peer).await {
            Ok(Some(row)) => {
                let now = self.options.clock.now().get().div_euclid(1000);
                Ok(
                    if row.role >= Role::Viewer
                        && row.removed_at.is_none()
                        && row.expires_at.is_none_or(|expires| expires > now)
                    {
                        Admitted
                    } else {
                        Refused
                    },
                )
            }
            Ok(None) | Err(StoreError::NotFound) => Ok(NoGrant),
            Err(error) => Err(error.into()),
        }
    }

    /// `None` leaves non-hosted, unjoined app data to ordinary peer reachability.
    pub(in crate::peer::core) async fn app_data_admission(
        &self,
        app: &str,
        from: &PeerKey,
        verified: bool,
        sibling: bool,
    ) -> Result<Option<bool>, PeerError> {
        if !self.app_peer_allowed(from).await? {
            return Ok(Some(false));
        }
        // the verified sibling may be the host replying to a device with no local policy.
        if sibling {
            return Ok(Some(verified));
        }
        let hosted = self
            .hosted_app_admission(app, verified.then_some(from), false)
            .await?;
        match hosted {
            HostedAdmission::Admitted => return Ok(Some(true)),
            HostedAdmission::Refused => return Ok(Some(false)),
            _ => {}
        }
        if self.joined_with(app, from).await? {
            return Ok(Some(
                verified || self.active_devices(from).await?.contains(from),
            ));
        }
        Ok(matches!(hosted, HostedAdmission::NoGrant).then_some(false))
    }

    /// refuses an oversize app data frame from its type alone, before it is decoded.
    pub(in crate::peer::core) fn app_data_oversize(&self, frame: &[u8]) -> bool {
        let oversize = frame.len() > APP_DATA_MAX_BYTES
            && super::super::reachability::class(frame).1 == "app_data";
        if oversize {
            self.count_app_drop("app_data_oversize");
        }
        oversize
    }

    fn count_app_drop(&self, label: &'static str) {
        self.inbound_budget.lock().unwrap().drop_frame(label);
    }

    /// hands an admitted frame to the app's subscribers, with `from` as the transport resolved it.
    pub(in crate::peer::core) fn deliver_app_data(&self, from: &PeerKey, app: String, body: Value) {
        let listeners: Vec<_> = match self.app_data.subscribers.lock().unwrap().get(&app) {
            Some(listeners) => listeners.values().cloned().collect(),
            None => {
                self.count_app_drop("app_data_unregistered");
                return;
            }
        };
        let now = self.options.clock.now().get();
        let allowed = self.app_data.senders.lock().unwrap().allow_with_limits(
            from,
            now,
            APP_DATA_PER_SENDER_PER_MINUTE,
            usize::MAX,
        );
        if !allowed {
            self.count_app_drop("app_data_rate");
            return;
        }
        let data = AppData {
            app,
            from: from.clone(),
            body,
        };
        for listener in listeners {
            let _ = catch_unwind(AssertUnwindSafe(|| listener(&data)));
        }
    }

    async fn send_app_data(&self, app: &str, to: &PeerKey, body: Value) -> AppSend {
        if !valid_app(app) {
            return AppSend::Refused;
        }
        let hosted = self
            .hosted_app_admission(app, Some(to), to == self.key())
            .await;
        if !matches!(hosted, Ok(HostedAdmission::NotHosted)) {
            let allowed = match hosted {
                Ok(HostedAdmission::Admitted) => true,
                Ok(HostedAdmission::NoGrant) => matches!(self.joined_with(app, to).await, Ok(true)),
                _ => false,
            };
            if !allowed || !matches!(self.app_peer_allowed(to).await, Ok(true)) {
                return AppSend::Refused;
            }
        }
        let message = json!({ "type": format!("{app}{SUFFIX}"), "v": VERSION, "body": body });
        let Ok(frame) = serde_json::to_vec(&message) else {
            return AppSend::Refused;
        };
        if frame.len() > APP_DATA_MAX_BYTES {
            return AppSend::Refused;
        }
        match self.check_app_access(to, app, true).await {
            Ok(super::AppAccessStatus::NoAccess) => return AppSend::Refused,
            Ok(_) => {}
            Err(error) => self.finding("app_access_check_failed", error),
        }
        let Ok(devices) = self.active_devices(to).await else {
            return AppSend::Unreachable;
        };
        if to == self.key() && devices.iter().all(|key| key == self.options.signer.key()) {
            return AppSend::Refused;
        }
        let mut delivered = false;
        for device in devices {
            if &device == self.options.signer.key() {
                continue;
            }
            if let Ok(stream) = self.dial_friend(&device, to).await {
                let state = self.state.lock().await;
                let announced = self.announce_devices(&state, to, stream.as_ref()).await;
                drop(state);
                if announced.is_ok() {
                    delivered |= stream.send(frame.clone()).await.is_ok();
                }
                stream.close();
            }
        }
        if delivered {
            AppSend::Delivered
        } else {
            AppSend::Unreachable
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_frame_cap_is_the_app_relay_item_cap() {
        let cap = crate::relay::relay_kind("haruspex:app")
            .unwrap()
            .caps
            .max_payload_bytes;
        assert_eq!(APP_DATA_MAX_BYTES as u64, cap);
    }

    #[test]
    fn only_unreserved_namespaces_are_addressed() {
        assert_eq!(addressed("wall:data"), Some("wall"));
        for kind in [
            "wall:paint",
            ":data",
            "haruspex:data",
            "haruspex.peer-core:data",
            "a:b:data",
            &format!("{}:data", "x".repeat(65)),
        ] {
            assert_eq!(addressed(kind), None, "{kind}");
        }
    }

    #[test]
    fn only_the_body_is_read_from_the_frame() {
        let decoded = decode(
            "wall",
            json!({"type": "wall:data", "v": 1, "from": "forged", "body": {"x": 1}}),
        );
        assert!(
            matches!(decoded, WireMessage::App { app, body } if app == "wall" && body == json!({"x": 1}))
        );
        assert!(matches!(
            decode("wall", json!({"type": "wall:data", "v": 2, "body": 1})),
            WireMessage::Other
        ));
    }

    #[cfg(feature = "test-utils")]
    #[tokio::test]
    async fn scoped_app_data_json_and_guard() {
        use crate::{
            identity::Ed25519Signer,
            peer::{PeerOptions, Reachability},
            social::{MemorySocialStore, SenderProfile},
            testing::peer::{LoopbackNetwork, ManualClock, SeqIds},
        };

        #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
        struct Payload {
            from: String,
            x: u64,
        }

        struct Unserializable;
        impl Serialize for Unserializable {
            fn serialize<S: serde::Serializer>(&self, _: S) -> Result<S::Ok, S::Error> {
                Err(serde::ser::Error::custom("cannot serialize"))
            }
        }

        let network = LoopbackNetwork::default();
        let open = |seed: u8, reachability| {
            let signer = Arc::new(Ed25519Signer::from_seed(&[seed; 32]));
            let key = signer.key().clone();
            let mut options = PeerOptions::new(
                SenderProfile {
                    name: format!("peer {seed}"),
                    bio: None,
                    avatar: None,
                    accent: None,
                },
                Arc::new(MemorySocialStore::new(key.clone()).unwrap()),
                Arc::new(network.transport_for(key.clone())),
                signer,
                Arc::new(ManualClock::default()),
                Arc::new(SeqIds::new("app-data")),
            );
            options.reachability = reachability;
            (key, PeerCore::open(options).unwrap())
        };
        let (sender_key, sender) = open(5, Reachability::default());
        let (receiver_key, receiver) = open(6, Reachability::Open);
        let received_raw = Arc::new(Mutex::new(Vec::new()));
        let received_typed = Arc::new(Mutex::new(Vec::new()));
        let raw = received_raw.clone();
        let _raw = receiver
            .for_app("wall")
            .subscribe(Arc::new(move |data| raw.lock().unwrap().push(data.clone())))
            .unwrap();
        let typed = received_typed.clone();
        let guard = receiver
            .for_app("wall")
            .subscribe_json::<Payload>(move |data, result| {
                typed
                    .lock()
                    .unwrap()
                    .push((data.clone(), result.map_err(|error| error.to_string())));
            })
            .unwrap();
        let fillers: Vec<_> = (0..APP_DATA_SUBSCRIBERS_PER_APP - 2)
            .map(|_| {
                receiver
                    .for_app("wall")
                    .subscribe(Arc::new(|_| {}))
                    .unwrap()
            })
            .collect();
        assert!(receiver
            .for_app("wall")
            .subscribe(Arc::new(|_| {}))
            .is_err());

        let payload = Payload {
            from: "forged".into(),
            x: 1,
        };
        assert_eq!(
            sender
                .for_app("wall")
                .send_json(&receiver_key, &payload)
                .await
                .unwrap(),
            AppSend::Delivered
        );
        network.settle().await.unwrap();
        let raw = received_raw.lock().unwrap()[0].clone();
        let (envelope, decoded) = received_typed.lock().unwrap()[0].clone();
        assert_eq!(envelope, raw);
        assert_eq!(envelope.app, "wall");
        assert_eq!(envelope.from, sender_key);
        assert_eq!(envelope.body, serde_json::to_value(&payload).unwrap());
        assert_eq!(decoded.unwrap(), payload);

        let invalid = json!({"from": "forged", "x": "not a number"});
        assert_eq!(
            sender
                .for_app("wall")
                .send(&receiver_key, invalid.clone())
                .await,
            AppSend::Delivered
        );
        network.settle().await.unwrap();
        let (envelope, decoded) = received_typed.lock().unwrap()[1].clone();
        assert_eq!(envelope.from, sender_key);
        assert_eq!(envelope.app, "wall");
        assert_eq!(envelope.body, invalid);
        assert!(decoded.is_err());
        assert_eq!(received_raw.lock().unwrap()[1], envelope);

        let tap = network.tap();
        let frames_before = tap.lock().unwrap().len();
        let dials_before = network.dial_count(&sender_key, &receiver_key);
        assert!(sender
            .for_app("wall")
            .send_json(&receiver_key, &Unserializable)
            .await
            .is_err());
        network.settle().await.unwrap();
        assert_eq!(tap.lock().unwrap().len(), frames_before);
        assert_eq!(network.dial_count(&sender_key, &receiver_key), dials_before);

        drop(guard);
        assert_eq!(
            sender.for_app("wall").send(&receiver_key, json!(2)).await,
            AppSend::Delivered
        );
        network.settle().await.unwrap();
        assert_eq!(received_raw.lock().unwrap().len(), 3);
        assert_eq!(received_typed.lock().unwrap().len(), 2);
        let typed = received_typed.clone();
        let guard = receiver
            .for_app("wall")
            .subscribe_json::<Payload>(move |data, result| {
                typed
                    .lock()
                    .unwrap()
                    .push((data.clone(), result.map_err(|error| error.to_string())));
            })
            .unwrap();
        assert!(receiver
            .for_app("wall")
            .subscribe(Arc::new(|_| {}))
            .is_err());
        guard.cancel();
        let replacement = receiver
            .for_app("wall")
            .subscribe(Arc::new(|_| {}))
            .unwrap();
        assert!(receiver
            .for_app("wall")
            .subscribe(Arc::new(|_| {}))
            .is_err());
        assert_eq!(
            sender.for_app("wall").send(&receiver_key, json!(3)).await,
            AppSend::Delivered
        );
        network.settle().await.unwrap();
        assert_eq!(received_raw.lock().unwrap().len(), 4);
        assert_eq!(received_typed.lock().unwrap().len(), 2);

        let raw_drop_count = Arc::new(Mutex::new(0));
        let raw_drop_observed = raw_drop_count.clone();
        let raw_cancel = receiver
            .for_app("other")
            .subscribe(Arc::new(move |_| {
                *raw_drop_observed.lock().unwrap() += 1;
            }))
            .unwrap();
        drop(raw_cancel);
        assert_eq!(
            sender.for_app("other").send(&receiver_key, json!(4)).await,
            AppSend::Delivered
        );
        network.settle().await.unwrap();
        assert_eq!(*raw_drop_count.lock().unwrap(), 1);
        let guarded_count = Arc::new(Mutex::new(0));
        let guarded_observed = guarded_count.clone();
        let raw_guard = receiver
            .for_app("other")
            .subscribe(Arc::new(move |_| {
                *guarded_observed.lock().unwrap() += 1;
            }))
            .unwrap()
            .on_drop();
        assert_eq!(
            sender.for_app("other").send(&receiver_key, json!(5)).await,
            AppSend::Delivered
        );
        network.settle().await.unwrap();
        drop(raw_guard);
        assert_eq!(
            sender.for_app("other").send(&receiver_key, json!(6)).await,
            AppSend::Delivered
        );
        network.settle().await.unwrap();
        assert_eq!(*guarded_count.lock().unwrap(), 1);
        assert_eq!(*raw_drop_count.lock().unwrap(), 3);

        let cancel_count = Arc::new(Mutex::new(0));
        let cancelled = cancel_count.clone();
        Cancel::new(move || *cancelled.lock().unwrap() += 1)
            .on_drop()
            .cancel();
        assert_eq!(*cancel_count.lock().unwrap(), 1);
        drop((fillers, replacement));
    }
}
