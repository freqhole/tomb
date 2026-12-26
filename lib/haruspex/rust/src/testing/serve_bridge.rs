//! a development bridge: serves one `PeerBridge` to a browser over http, so a web ui can run
//! against a rust peer without a shell window. the typescript side is `createHttpChannel` in
//! `@freqhole/haruspex/testing`. loopback only and token-gated; never a production transport.

use std::{io, net::SocketAddr, sync::Arc};

use axum::{
    extract::{ws::Message, Query, State, WebSocketUpgrade},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::Value;
use tokio::sync::broadcast::{self, error::RecvError};

use crate::peer::{Cancel, PeerBridge};

struct EventForward(Cancel);

impl Drop for EventForward {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

#[derive(Clone)]
struct Served {
    bridge: Arc<PeerBridge>,
    events: broadcast::Sender<Value>,
    token: Arc<str>,
}

#[derive(Deserialize)]
struct Auth {
    token: String,
}

/// serves `POST /call?token=` (a bridge request in, its reply out) and `GET /events?token=` (a
/// websocket carrying every event sent on `events`, such as `changed_event()` from
/// `on_change`, and the forwarded peer events) on `addr`, which must be a loopback address.
/// runs until the listener fails.
pub async fn serve_bridge(
    bridge: Arc<PeerBridge>,
    events: broadcast::Sender<Value>,
    addr: SocketAddr,
    token: String,
) -> io::Result<()> {
    if !addr.ip().is_loopback() || token.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "the dev bridge needs a loopback address and a token",
        ));
    }
    let event_sender = events.clone();
    let _peer_events = EventForward(
        bridge
            .subscribe_events(move |event| {
                let _ = event_sender.send(event);
            })
            .map_err(io::Error::other)?,
    );
    let served = Served {
        bridge,
        events,
        token: token.into(),
    };
    let app = Router::new()
        .route("/call", post(call))
        .route("/events", get(events_socket))
        .with_state(served);
    axum::serve(tokio::net::TcpListener::bind(addr).await?, app).await
}

// the body is read as text so a browser can send it as a simple cross-origin request.
async fn call(State(served): State<Served>, Query(auth): Query<Auth>, body: String) -> Response {
    if auth.token != *served.token {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let request = serde_json::from_str(&body).unwrap_or(Value::Null);
    let reply = served.bridge.handle(request).await;
    ([(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")], Json(reply)).into_response()
}

async fn events_socket(
    State(served): State<Served>,
    Query(auth): Query<Auth>,
    upgrade: WebSocketUpgrade,
) -> Response {
    if auth.token != *served.token {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let mut events = served.events.subscribe();
    upgrade.on_upgrade(|mut socket| async move {
        loop {
            let event = match events.recv().await {
                Ok(event) => event.to_string(),
                Err(RecvError::Lagged(_)) => continue,
                Err(RecvError::Closed) => break,
            };
            if socket.send(Message::Text(event.into())).await.is_err() {
                break;
            }
        }
    })
}
