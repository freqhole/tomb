//! `freqhole-events/1` ALPN protocol — bi-directional event streaming,
//! shared across every typed event domain (job progress, radio request
//! queues, and whatever comes next)
//!
//! one subscription per bi-stream; the wire format is newline-delimited
//! JSON (matches the existing json-over-bistream convention in this
//! crate, but framed by `\n` so reader and writer can both progress
//! concurrently).
//!
//! the plan in `docs/bidirectional-job-progress-plan.md` (p4) describes
//! the original (job-events-only) flow, generalized here to cover any
//! domain:
//!
//! 1. peer dials this ALPN and opens a bi-stream
//! 2. server resolves `Caller` via `get_caller_for_peer(peer_id)` for
//!    each subscription; if unresolved -> `Close { Unauthorized }` and exit
//! 3. peer writes `Subscribe { id, filter }` or
//!    `SubscribeRadioQueue { id, filter }` (one line of JSON)
//! 4. server replies with `Snapshot { id, items }` or
//!    `RadioQueueSnapshot { id, items }`
//! 5. server forwards each `Event { id, evt }`/`RadioQueueEvent { id, evt }`
//!    from the matching domain's own `subscribe_filtered` until stream
//!    end / lag / unsubscribe - `forward_events` below is the one shared
//!    implementation of this loop, generic over which domain's typed
//!    event stream it's forwarding, so the fiddly concurrent
//!    read-vs-forward logic is written once rather than duplicated per
//!    domain behind a second near-identical protocol.
//! 6. peer may write `Unsubscribe { id }` at any time; server replies
//!    `Close { ClientUnsubscribed }` and finishes
//!
//! job-events visibility is per-event via `caller_can_see` (already
//! baked into `job_events::subscribe_filtered`). radio-queue events have
//! no per-caller visibility check - any authenticated member may already
//! list/remove/clear/reorder any station's queue (see
//! `offal::music::radio`'s route doc comments), so there's nothing extra
//! to enforce here beyond checking the peer before each delivered frame.
//! a revoked idle subscription closes when its next event arrives.

use crate::federation::transport::handler::get_caller_for_peer;
use crate::jobs::job_events::{self, CloseReason, EventFilter, JobEvent, JobStateSnapshot};
use crate::offal::music::radio::RadioQueuedRequestInfo;
use crate::offal::Caller;
use crate::radio::queue_events::{self, RadioQueueEvent, RadioQueueEventFilter};
use futures_util::{Stream, StreamExt};
use iroh::endpoint::Connection;
use iroh::protocol::{AcceptError, ProtocolHandler};
use iroh::PublicKey;
use serde::{Deserialize, Serialize};
use std::pin::Pin;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, BufReader};
use tracing::{debug, info, warn};

/// ALPN protocol identifier for the bi-directional event channel -
/// shared by every event domain (job progress, radio request queues,
/// and whatever comes next), not one-ALPN-per-domain: the hard,
/// domain-agnostic part (iroh bi-stream handling, caller auth,
/// newline-delimited JSON framing, the subscribe/snapshot/event/close
/// state machine) is identical regardless of what's actually flowing
/// through it, so it's written once in `handle_stream`/`forward_events`
/// below and reused, rather than duplicated per domain behind a second
/// near-identical ALPN registration.
pub const EVENTS_ALPN: &[u8] = b"freqhole-events/1";

/// messages a subscriber sends on the events channel.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum EventsClientMsg {
    /// open a job-events subscription with the given filter. server must
    /// reply with `Snapshot` then 0..N `Event` messages.
    Subscribe {
        id: u64,
        filter: EventFilter,
    },
    /// open a radio-queue-events subscription for one station. server
    /// must reply with `RadioQueueSnapshot` then 0..N `RadioQueueEvent`
    /// messages.
    SubscribeRadioQueue {
        id: u64,
        filter: RadioQueueEventFilter,
    },
    SubscribeLibraryAvailability {
        id: u64,
    },
    /// tear down the subscription (either kind). server replies with
    /// `Close { ClientUnsubscribed }` and finishes the stream.
    Unsubscribe {
        id: u64,
    },
}

/// messages the server emits on the events channel.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum EventsServerMsg {
    /// one-shot hydration of currently-active jobs that match the filter
    /// and the caller's visibility.
    Snapshot {
        id: u64,
        items: Vec<JobStateSnapshot>,
    },
    /// a single live job event matching the filter.
    Event { id: u64, evt: JobEvent },
    /// one-shot hydration of a station's current request queue.
    RadioQueueSnapshot {
        id: u64,
        items: Vec<RadioQueuedRequestInfo>,
    },
    /// a single live radio-queue event matching the filter.
    RadioQueueEvent { id: u64, evt: RadioQueueEvent },
    /// latest revision, used for both initial hydration and subsequent changes.
    LibraryAvailability { id: u64, revision: String },
    /// terminal frame; no more events on this stream.
    Close { id: u64, reason: CloseReason },
}

impl EventsServerMsg {
    /// constructs the `Event` variant - a plain fn (not a closure) so
    /// `forward_events`'s generic `wrap_event: fn(u64, T) -> EventsServerMsg`
    /// parameter can take it directly by name.
    fn event(id: u64, evt: JobEvent) -> Self {
        EventsServerMsg::Event { id, evt }
    }

    /// constructs the `RadioQueueEvent` variant - same reasoning as
    /// `event` above.
    fn radio_queue_event(id: u64, evt: RadioQueueEvent) -> Self {
        EventsServerMsg::RadioQueueEvent { id, evt }
    }

    fn library_availability(id: u64, revision: String) -> Self {
        EventsServerMsg::LibraryAvailability { id, revision }
    }
}

/// ProtocolHandler wrapper so the events ALPN can be registered on the
/// iroh Router alongside `freqhole/1` and `freqhole-blobz`.
#[derive(Debug, Clone)]
pub struct EventsProtocol {
    _inner: Arc<()>,
}

impl EventsProtocol {
    pub fn new() -> Self {
        Self {
            _inner: Arc::new(()),
        }
    }
}

impl Default for EventsProtocol {
    fn default() -> Self {
        Self::new()
    }
}

impl ProtocolHandler for EventsProtocol {
    async fn accept(&self, conn: Connection) -> std::result::Result<(), AcceptError> {
        let peer_id = conn.remote_id();
        info!(
            "[events-protocol] accepted connection from peer: {}",
            peer_id
        );
        handle_incoming(peer_id, conn).await;
        Ok(())
    }

    async fn shutdown(&self) {
        info!("[events-protocol] shutting down");
    }
}

/// handle an incoming events connection.
///
/// accepts streams in a loop and spawns one task per bi-stream. each
/// task lives for the lifetime of a single subscription.
pub async fn handle_incoming(peer_node_id: PublicKey, conn: iroh::endpoint::Connection) {
    let node_id_str = peer_node_id.to_string();
    let node_id_short = node_id_str.chars().take(16).collect::<String>();

    let caller = get_caller_for_peer(&node_id_str).await;
    if caller.is_none() {
        warn!(
            "[events-p2p] rejecting events connection from unknown peer: {}",
            node_id_short
        );
        conn.close(1u32.into(), b"unauthorized");
        return;
    }
    let caller = caller.unwrap();
    info!(
        "[events-p2p] accepted events connection from {} (user={})",
        node_id_short, caller.username
    );

    loop {
        match conn.accept_bi().await {
            Ok((send, recv)) => {
                let node_id = node_id_str.clone();
                let node_id_short = node_id_short.clone();
                tokio::spawn(async move {
                    if let Err(e) = handle_stream(send, recv, &node_id, &node_id_short).await {
                        warn!("[events-p2p] stream error from {}: {}", node_id_short, e);
                    }
                });
            }
            Err(e) => {
                info!(
                    "[events-p2p] connection closed from {}: {}",
                    node_id_short, e
                );
                break;
            }
        }
    }
}

/// handle one bi-stream: read `Subscribe`/`SubscribeRadioQueue`, send the
/// matching `Snapshot`/`RadioQueueSnapshot`, forward live events via
/// `forward_events` (shared across both domains), watch for
/// `Unsubscribe`, terminate with `Close`.
async fn handle_stream(
    mut send: iroh::endpoint::SendStream,
    recv: iroh::endpoint::RecvStream,
    node_id: &str,
    node_id_short: &str,
) -> Result<(), String> {
    let mut reader = BufReader::new(recv);

    // read the first line (Subscribe/SubscribeRadioQueue/Unsubscribe).
    let mut line = String::new();
    let n = reader
        .read_line(&mut line)
        .await
        .map_err(|e| format!("failed to read subscribe frame: {}", e))?;
    if n == 0 {
        return Err("stream closed before subscribe".to_string());
    }

    let req: EventsClientMsg = serde_json::from_str(line.trim_end())
        .map_err(|e| format!("failed to parse subscribe frame: {}", e))?;

    let id = match &req {
        EventsClientMsg::Subscribe { id, .. }
        | EventsClientMsg::SubscribeRadioQueue { id, .. }
        | EventsClientMsg::SubscribeLibraryAvailability { id }
        | EventsClientMsg::Unsubscribe { id } => *id,
    };
    let Some(caller) = get_caller_for_peer(node_id).await else {
        write_msg(
            &mut send,
            &EventsServerMsg::Close {
                id,
                reason: CloseReason::Unauthorized,
            },
        )
        .await?;
        send.finish()
            .map_err(|e| format!("failed to finish stream: {}", e))?;
        return Ok(());
    };

    match req {
        EventsClientMsg::Subscribe { id, filter } => {
            info!(
                "[events-p2p] subscribe id={} from {} (user={})",
                id, node_id_short, caller.username
            );
            let items = job_events::snapshot(&filter, &caller).await;
            if !write_authorized(
                &mut send,
                node_id,
                &caller,
                id,
                &EventsServerMsg::Snapshot { id, items },
            )
            .await?
            {
                send.finish()
                    .map_err(|e| format!("failed to finish stream: {}", e))?;
                return Ok(());
            }

            let live = job_events::subscribe_filtered(filter, caller.clone());
            let live: Pin<Box<dyn Stream<Item = Result<JobEvent, CloseReason>> + Send>> =
                Box::pin(live);
            forward_events(
                id,
                &mut send,
                &mut reader,
                live,
                EventsServerMsg::event,
                node_id,
                &caller,
                node_id_short,
            )
            .await?;
        }
        EventsClientMsg::SubscribeRadioQueue { id, filter } => {
            info!(
                "[events-p2p] subscribe (radio queue) id={} station={} from {} (user={})",
                id, filter.station_id, node_id_short, caller.username
            );
            let items = crate::offal::music::radio::snapshot_for_station(&filter.station_id).await;
            if !write_authorized(
                &mut send,
                node_id,
                &caller,
                id,
                &EventsServerMsg::RadioQueueSnapshot { id, items },
            )
            .await?
            {
                send.finish()
                    .map_err(|e| format!("failed to finish stream: {}", e))?;
                return Ok(());
            }

            let live = queue_events::subscribe_filtered(filter);
            let live: Pin<Box<dyn Stream<Item = Result<RadioQueueEvent, CloseReason>> + Send>> =
                Box::pin(live);
            forward_events(
                id,
                &mut send,
                &mut reader,
                live,
                EventsServerMsg::radio_queue_event,
                node_id,
                &caller,
                node_id_short,
            )
            .await?;
        }
        EventsClientMsg::SubscribeLibraryAvailability { id } => {
            let live = crate::external_storage::availability_events::subscribe()
                .await
                .map_err(|error| format!("could not subscribe to library availability: {error}"))?;
            forward_events(
                id,
                &mut send,
                &mut reader,
                live,
                EventsServerMsg::library_availability,
                node_id,
                &caller,
                node_id_short,
            )
            .await?;
        }
        EventsClientMsg::Unsubscribe { id } => {
            // peer sent unsubscribe without subscribing — echo a close and
            // finish so they don't hang waiting for a frame.
            write_msg(
                &mut send,
                &EventsServerMsg::Close {
                    id,
                    reason: CloseReason::ClientUnsubscribed,
                },
            )
            .await?;
        }
    }

    send.finish()
        .map_err(|e| format!("failed to finish stream: {}", e))?;
    Ok(())
}

/// shared body of `handle_stream` once the specific subscription (job vs
/// radio-queue) has been resolved to a concrete typed live stream - the
/// concurrent unsubscribe-vs-event select! loop is identical regardless
/// of which domain's events are flowing, so it's written once here and
/// reused by both call sites above, rather than duplicated per domain.
/// `wrap_event` turns one typed event (`JobEvent`/`RadioQueueEvent`) into
/// the right `EventsServerMsg` variant - a plain fn pointer
/// (`EventsServerMsg::event`/`EventsServerMsg::radio_queue_event` below),
/// not a closure, since neither needs to capture anything.
async fn forward_events<T>(
    id: u64,
    send: &mut iroh::endpoint::SendStream,
    reader: &mut BufReader<iroh::endpoint::RecvStream>,
    mut live: Pin<Box<dyn Stream<Item = Result<T, CloseReason>> + Send>>,
    wrap_event: fn(u64, T) -> EventsServerMsg,
    node_id: &str,
    caller: &Caller,
    node_id_short: &str,
) -> Result<(), String> {
    // persistent buffer for inbound client frames. select! may cancel an
    // in-flight read_line; reset the buffer at the top of each iteration
    // so a partial read on a cancelled future doesn't contaminate the
    // next attempt.
    let mut inbox = String::new();

    // concurrently read for Unsubscribe.
    loop {
        inbox.clear();
        tokio::select! {
            biased;

            // unsubscribe / disconnect detection.
            read = reader.read_line(&mut inbox) => {
                match read {
                    Ok(0) => {
                        debug!(
                            "[events-p2p] peer closed read side (id={}, peer={})",
                            id, node_id_short
                        );
                        // best-effort close frame; peer may already be gone.
                        let _ = write_msg(
                            send,
                            &EventsServerMsg::Close {
                                id,
                                reason: CloseReason::ClientUnsubscribed,
                            },
                        )
                        .await;
                        break;
                    }
                    Ok(_) => {
                        // treat any inbound frame as an unsubscribe for v1.
                        // (parsing the frame and matching `Unsubscribe { id }`
                        // is left for a follow-up — the only message a peer
                        // sends post-subscribe today is unsubscribe.)
                        info!(
                            "[events-p2p] unsubscribe id={} from {}",
                            id, node_id_short
                        );
                        write_msg(
                            send,
                            &EventsServerMsg::Close {
                                id,
                                reason: CloseReason::ClientUnsubscribed,
                            },
                        )
                        .await?;
                        break;
                    }
                    Err(e) => {
                        // `{}` alone collapses timeout/reset/explicit-close/etc
                        // into the same short "connection lost" text - `{:?}`
                        // surfaces the actual quinn/io error variant underneath.
                        warn!(
                            "[events-p2p] read error on stream id={} peer={}: {} ({:?})",
                            id, node_id_short, e, e
                        );
                        let _ = write_msg(
                            send,
                            &EventsServerMsg::Close {
                                id,
                                reason: CloseReason::Internal(format!("read error: {}", e)),
                            },
                        )
                        .await;
                        break;
                    }
                }
            }

            evt = live.next() => {
                match evt {
                    Some(Ok(evt)) => {
                        match write_authorized(send, node_id, caller, id, &wrap_event(id, evt)).await {
                            Ok(true) => {}
                            Ok(false) => break,
                            Err(e) => {
                                warn!(
                                    "[events-p2p] write error on stream id={} peer={}: {}",
                                    id, node_id_short, e
                                );
                                break;
                            }
                        }
                    }
                    Some(Err(reason)) => {
                        // broker signaled a terminal close (lag, etc).
                        let _ = write_msg(
                            send,
                            &EventsServerMsg::Close { id, reason },
                        )
                        .await;
                        break;
                    }
                    None => {
                        // broker stream ended (sender dropped).
                        let _ = write_msg(
                            send,
                            &EventsServerMsg::Close {
                                id,
                                reason: CloseReason::Internal(
                                    "broker stream ended".to_string(),
                                ),
                            },
                        )
                        .await;
                        break;
                    }
                }
            }
        }
    }

    Ok(())
}

async fn write_authorized(
    send: &mut iroh::endpoint::SendStream,
    node_id: &str,
    caller: &Caller,
    id: u64,
    msg: &EventsServerMsg,
) -> Result<bool, String> {
    let current = get_caller_for_peer(node_id).await;
    if current
        .is_some_and(|current| current.user_id == caller.user_id && current.role == caller.role)
    {
        write_msg(send, msg).await?;
        Ok(true)
    } else {
        write_msg(
            send,
            &EventsServerMsg::Close {
                id,
                reason: CloseReason::Unauthorized,
            },
        )
        .await?;
        Ok(false)
    }
}

/// write one newline-delimited JSON frame.
async fn write_msg(
    send: &mut iroh::endpoint::SendStream,
    msg: &EventsServerMsg,
) -> Result<(), String> {
    let mut bytes =
        serde_json::to_vec(msg).map_err(|e| format!("failed to serialize events frame: {}", e))?;
    bytes.push(b'\n');
    send.write_all(&bytes)
        .await
        .map_err(|e| format!("failed to write events frame: {}", e))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn library_availability_wire_frames() {
        let request: EventsClientMsg = serde_json::from_value(serde_json::json!({
            "type": "subscribe_library_availability", "id": 7
        }))
        .unwrap();
        assert!(matches!(
            request,
            EventsClientMsg::SubscribeLibraryAvailability { id: 7 }
        ));
        let frame = EventsServerMsg::library_availability(7, "latest".into());
        assert_eq!(
            serde_json::to_value(frame).unwrap(),
            serde_json::json!({
                "type": "library_availability", "id": 7, "revision": "latest"
            })
        );
    }
    use crate::jobs::job_events::EntityRef;
    use crate::jobs::JobType;

    #[test]
    fn subscribe_message_roundtrip() {
        let msg = EventsClientMsg::Subscribe {
            id: 42,
            filter: EventFilter {
                kinds: Some(vec![JobType::MbAlbumSearch]),
                job_ids: None,
                session_ids: None,
                entity_refs: Some(vec![EntityRef::Album("alb-1".to_string())]),
            },
        };
        let s = serde_json::to_string(&msg).unwrap();
        let back: EventsClientMsg = serde_json::from_str(&s).unwrap();
        match back {
            EventsClientMsg::Subscribe { id, filter } => {
                assert_eq!(id, 42);
                assert_eq!(filter.kinds.as_ref().unwrap().len(), 1);
                assert_eq!(filter.entity_refs.as_ref().unwrap().len(), 1);
            }
            _ => panic!("expected Subscribe"),
        }
    }

    #[test]
    fn unsubscribe_message_roundtrip() {
        let msg = EventsClientMsg::Unsubscribe { id: 7 };
        let s = serde_json::to_string(&msg).unwrap();
        let back: EventsClientMsg = serde_json::from_str(&s).unwrap();
        assert!(matches!(back, EventsClientMsg::Unsubscribe { id: 7 }));
    }

    #[test]
    fn server_close_message_roundtrip() {
        let msg = EventsServerMsg::Close {
            id: 1,
            reason: CloseReason::ClientUnsubscribed,
        };
        let s = serde_json::to_string(&msg).unwrap();
        let back: EventsServerMsg = serde_json::from_str(&s).unwrap();
        match back {
            EventsServerMsg::Close { id, reason } => {
                assert_eq!(id, 1);
                assert!(matches!(reason, CloseReason::ClientUnsubscribed));
            }
            _ => panic!("expected Close"),
        }
    }

    #[test]
    fn server_snapshot_message_roundtrip() {
        let msg = EventsServerMsg::Snapshot {
            id: 9,
            items: vec![],
        };
        let s = serde_json::to_string(&msg).unwrap();
        let back: EventsServerMsg = serde_json::from_str(&s).unwrap();
        match back {
            EventsServerMsg::Snapshot { id, items } => {
                assert_eq!(id, 9);
                assert!(items.is_empty());
            }
            _ => panic!("expected Snapshot"),
        }
    }

    #[test]
    fn subscribe_radio_queue_message_roundtrip() {
        let msg = EventsClientMsg::SubscribeRadioQueue {
            id: 5,
            filter: RadioQueueEventFilter {
                station_id: "station-1".to_string(),
            },
        };
        let s = serde_json::to_string(&msg).unwrap();
        let back: EventsClientMsg = serde_json::from_str(&s).unwrap();
        match back {
            EventsClientMsg::SubscribeRadioQueue { id, filter } => {
                assert_eq!(id, 5);
                assert_eq!(filter.station_id, "station-1");
            }
            _ => panic!("expected SubscribeRadioQueue"),
        }
    }

    #[test]
    fn server_radio_queue_snapshot_message_roundtrip() {
        let msg = EventsServerMsg::RadioQueueSnapshot {
            id: 3,
            items: vec![],
        };
        let s = serde_json::to_string(&msg).unwrap();
        let back: EventsServerMsg = serde_json::from_str(&s).unwrap();
        match back {
            EventsServerMsg::RadioQueueSnapshot { id, items } => {
                assert_eq!(id, 3);
                assert!(items.is_empty());
            }
            _ => panic!("expected RadioQueueSnapshot"),
        }
    }

    #[test]
    fn server_radio_queue_event_message_roundtrip() {
        let msg = EventsServerMsg::RadioQueueEvent {
            id: 4,
            evt: RadioQueueEvent::Cleared {
                station_id: "station-2".to_string(),
            },
        };
        let s = serde_json::to_string(&msg).unwrap();
        let back: EventsServerMsg = serde_json::from_str(&s).unwrap();
        match back {
            EventsServerMsg::RadioQueueEvent { id, evt } => {
                assert_eq!(id, 4);
                match evt {
                    RadioQueueEvent::Cleared { station_id } => {
                        assert_eq!(station_id, "station-2");
                    }
                    other => panic!("unexpected event: {other:?}"),
                }
            }
            _ => panic!("expected RadioQueueEvent"),
        }
    }

    #[test]
    fn alpn_is_freqhole_events_v1() {
        assert_eq!(EVENTS_ALPN, b"freqhole-events/1");
    }
}
