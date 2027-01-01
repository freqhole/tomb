use std::{future::Future, io, pin::Pin, sync::Arc};

use async_trait::async_trait;

use crate::{identity::PeerKey, social::UnixMillis};

/// stops a registration or scheduled callback; safe to call more than once.
#[must_use = "call the handle to cancel"]
pub struct Cancel(Box<dyn Fn() + Send + Sync>);

impl Cancel {
    pub fn new(cancel: impl Fn() + Send + Sync + 'static) -> Self {
        Self(Box::new(cancel))
    }

    pub fn cancel(&self) {
        (self.0)();
    }

    /// cancels this registration when the returned guard is dropped.
    pub fn on_drop(self) -> CancelOnDrop {
        CancelOnDrop(self)
    }
}

/// an opt-in cancellation guard; dropping a raw `Cancel` still does nothing.
#[must_use = "keep the guard alive while the registration is needed"]
pub struct CancelOnDrop(Cancel);

impl CancelOnDrop {
    pub fn cancel(self) {
        drop(self);
    }
}

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

/// injected time so peers can run without consulting wall time.
pub trait Clock: Send + Sync {
    fn now(&self) -> UnixMillis;

    /// runs once at `at`, or on the next advance if already past.
    fn schedule(&self, at: UnixMillis, run: Box<dyn FnOnce() + Send>) -> Cancel;
}

/// provides unique ids for decisions and records.
pub trait IdSource: Send + Sync {
    fn next(&self, purpose: &str) -> String;
}

/// one ordered, bidirectional channel of whole protocol frames.
#[async_trait]
pub trait Stream: Send + Sync {
    /// sends one frame, with any adapter-specific framing handled by the adapter.
    async fn send(&self, frame: Vec<u8>) -> io::Result<()>;

    /// receives the next frame, or `None` at the end of the stream.
    async fn next_frame(&self) -> io::Result<Option<Vec<u8>>>;

    /// closes both directions; queued frames may still be read.
    fn close(&self);

    /// closes the underlying outbound connection after a reply deadline expires.
    /// adapters without pooled connections only close this stream.
    fn close_stale(&self) {
        self.close();
    }
}

/// an inbound handler that can be awaited until it finishes processing the stream.
pub type StreamHandler = Arc<
    dyn Fn(PeerKey, Box<dyn Stream>) -> Pin<Box<dyn Future<Output = io::Result<()>> + Send>>
        + Send
        + Sync,
>;

pub type ReachableHandler = Arc<dyn Fn(Option<PeerKey>) + Send + Sync>;
pub type StatusHandler = Arc<dyn Fn(TransportStatus) + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, zod_gen_derive::ZodSchema)]
pub enum TransportStatus {
    #[serde(rename = "online")]
    Online,
    #[serde(rename = "connecting")]
    Connecting,
    #[serde(rename = "offline")]
    Offline,
}

/// a transport addresses a peer by identity key, not by an adapter-specific endpoint id.
#[async_trait]
pub trait Transport: Send + Sync {
    /// the local peer's key.
    fn self_key(&self) -> &PeerKey;

    /// opens a bidirectional stream to the given peer.
    async fn dial(&self, to: &PeerKey) -> Result<Box<dyn Stream>, DialError>;

    /// opens a stream to a device belonging to the given identity.
    async fn dial_for_identity(
        &self,
        to: &PeerKey,
        _identity: &PeerKey,
    ) -> Result<Box<dyn Stream>, DialError> {
        self.dial(to).await
    }

    /// starts network work; peers call this in the background after their first local snapshot.
    async fn start(&self) -> io::Result<()> {
        Ok(())
    }

    fn status(&self) -> TransportStatus {
        TransportStatus::Online
    }

    fn subscribe_status(&self, _handler: StatusHandler) -> Cancel {
        Cancel::new(|| {})
    }

    /// registers for inbound streams with the remote key authenticated by the transport.
    fn on_stream(&self, handler: StreamHandler) -> Cancel;

    /// reports a newly reachable identity, or `None` when local connectivity returns.
    /// peers also observe verified arrivals, so transports without a signal can use the default.
    fn on_reachable(&self, _handler: ReachableHandler) -> Cancel {
        Cancel::new(|| {})
    }

    /// closes transport resources; safe to call more than once.
    /// transports that own resources must override the default no-op.
    async fn shutdown(&self) -> io::Result<()> {
        Ok(())
    }
}

/// the reason a transport could not open a stream.
#[derive(Debug, Clone, Copy, Eq, PartialEq, thiserror::Error)]
#[non_exhaustive]
pub enum DialErrorKind {
    #[error("unreachable")]
    Unreachable,
    #[error("refused")]
    Refused,
    #[error("timeout")]
    Timeout,
    #[error("busy")]
    Busy,
}

/// a dial failure with an optional transport diagnostic.
#[derive(Debug, Clone, Eq, PartialEq, thiserror::Error)]
#[error("{kind}{}", .detail.as_ref().map(|detail| format!(": {detail}")).unwrap_or_default())]
#[non_exhaustive]
pub struct DialError {
    pub kind: DialErrorKind,
    pub detail: Option<String>,
}

impl DialError {
    pub fn new(kind: DialErrorKind, detail: Option<String>) -> Self {
        Self { kind, detail }
    }
}
