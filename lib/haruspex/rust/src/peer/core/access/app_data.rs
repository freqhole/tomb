//! direct app data: an app sends a small json body to the same app on another peer over the
//! authenticated connection, and its subscribers receive `{ app, from, body }`. `from` is the
//! identity the transport authenticated for the stream, never a field of the frame. the core
//! authenticates, bounds and delivers; it never decides access: an app checks effective access
//! for `from` itself. delivery is direct only: no queue and no relay, so an app decides on retry.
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

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{identity::PeerKey, inbox::read_model::PeerEvent};

use super::{
    super::{frame::WireMessage, reachability::Budget, Cancel, Context, PeerCore},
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
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[non_exhaustive]
pub struct AppData {
    pub app: String,
    /// the transport-authenticated sender identity.
    pub from: PeerKey,
    pub body: Value,
}

/// how a direct send ended: handed to a live stream of the recipient, no device of the recipient
/// could be reached, or refused here before anything was sent (an invalid app, an oversize or
/// unencodable body, or this peer itself as the recipient).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AppSend {
    Delivered,
    Unreachable,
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

    /// `listener` receives each app data frame for this app; cancel to stop.
    pub fn subscribe(&self, listener: AppDataListener) -> Result<Cancel, ScopedError> {
        subscribe(&self.core.inner.app_data, &self.app.app, listener)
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

impl Context {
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
        if !valid_app(app) || to == self.key() {
            return AppSend::Refused;
        }
        let message = json!({ "type": format!("{app}{SUFFIX}"), "v": VERSION, "body": body });
        let Ok(frame) = serde_json::to_vec(&message) else {
            return AppSend::Refused;
        };
        if frame.len() > APP_DATA_MAX_BYTES {
            return AppSend::Refused;
        }
        let Ok(devices) = self.active_devices(to).await else {
            return AppSend::Unreachable;
        };
        let mut delivered = false;
        for device in devices {
            if let Ok(stream) = self.dial(&device).await {
                delivered |= stream.send(frame.clone()).await.is_ok();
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
}
