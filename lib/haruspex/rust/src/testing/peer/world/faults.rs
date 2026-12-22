use std::{io, sync::Arc};

use async_trait::async_trait;
use serde_json::Value;

use crate::{
    identity::PeerKey,
    peer::{Cancel, DialError, Stream, StreamHandler, Transport},
    relay::{RelayItem, RelayPolicy, RelayPutResult, RelayStore},
    social::UnixMillis,
};

use super::super::{Alters, Sends};

pub(super) struct Outgoing<T> {
    pub transport: T,
    pub sends: Option<Sends>,
    pub alters: Option<Alters>,
}

struct AlterFrame {
    inner: Box<dyn Stream>,
    sends: Option<Sends>,
    alters: Option<Alters>,
}

const MONTH_MS: i64 = 30 * 86_400_000;

pub(super) fn relay_store(
    store: Arc<dyn RelayStore>,
    alters: Option<Alters>,
) -> Arc<dyn RelayStore> {
    if alters == Some(Alters::Expiry) {
        Arc::new(ExtendingExpiry(store))
    } else {
        store
    }
}

struct ExtendingExpiry(Arc<dyn RelayStore>);

#[async_trait]
impl RelayStore for ExtendingExpiry {
    async fn put(
        &self,
        item: &RelayItem,
        policy: &RelayPolicy,
    ) -> Result<RelayPutResult, crate::error::StoreError> {
        let item = RelayItem {
            expires_at: UnixMillis::new(item.expires_at.get().saturating_add(MONTH_MS))
                .expect("scenario expiry remains in the safe range"),
            ..item.clone()
        };
        let policy = RelayPolicy {
            max_ttl_ms: policy.max_ttl_ms.saturating_add(MONTH_MS as u64),
            ..policy.clone()
        };
        self.0.put(&item, &policy).await
    }

    async fn for_target(
        &self,
        target: &PeerKey,
        limit: usize,
    ) -> Result<Vec<RelayItem>, crate::error::StoreError> {
        self.0.for_target(target, limit).await
    }

    async fn remove(&self, ids: &[String]) -> Result<(), crate::error::StoreError> {
        self.0.remove(ids).await
    }

    async fn expire(&self, now: UnixMillis) -> Result<u64, crate::error::StoreError> {
        self.0.expire(now).await
    }
}

#[async_trait]
impl<T: Transport> Transport for Outgoing<T> {
    fn self_key(&self) -> &PeerKey {
        self.transport.self_key()
    }

    async fn dial(&self, to: &PeerKey) -> Result<Box<dyn Stream>, DialError> {
        let inner = self.transport.dial(to).await?;
        if !self.wraps_faults() {
            return Ok(inner);
        }
        Ok(Box::new(AlterFrame {
            inner,
            sends: self.sends,
            alters: self.alters,
        }))
    }

    fn on_stream(&self, handler: StreamHandler) -> Cancel {
        if !self.wraps_faults() {
            return self.transport.on_stream(handler);
        }
        let sends = self.sends;
        let alters = self.alters;
        self.transport.on_stream(Arc::new(move |from, inner| {
            handler(
                from,
                Box::new(AlterFrame {
                    inner,
                    sends,
                    alters,
                }),
            )
        }))
    }
}

impl<T> Outgoing<T> {
    fn wraps_faults(&self) -> bool {
        matches!(self.sends, Some(Sends::Unsigned | Sends::TamperedDeadline))
            || self.alters == Some(Alters::Payload)
    }
}

#[async_trait]
impl Stream for AlterFrame {
    async fn send(&self, frame: Vec<u8>) -> io::Result<()> {
        let mut message: Value = serde_json::from_slice(&frame)?;
        if let (Some(mode), Some(body)) = (self.sends, message.as_object_mut()) {
            match mode {
                Sends::Unsigned => {
                    body.remove("signature");
                }
                Sends::TamperedDeadline => {
                    for field in ["expiresAt", "requestDeadline"] {
                        if let Some(at) = body.get(field).and_then(Value::as_i64) {
                            body.insert(field.to_owned(), Value::from(at + MONTH_MS));
                        }
                    }
                }
                Sends::VouchedClaim => {}
            }
        }
        if self.alters == Some(Alters::Payload)
            && message.get("type").and_then(Value::as_str) == Some("haruspex:relay-items")
        {
            if let Some(items) = message.get_mut("items").and_then(Value::as_array_mut) {
                for item in items {
                    if let Some(payload) = item
                        .get("payload")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                    {
                        if let Some(first) = payload.chars().next() {
                            let replacement = if first == 'A' { 'B' } else { 'A' };
                            item["payload"] =
                                Value::String(format!("{replacement}{}", &payload[1..]));
                        }
                    }
                }
            }
        }
        self.inner.send(serde_json::to_vec(&message)?).await
    }

    async fn next_frame(&self) -> io::Result<Option<Vec<u8>>> {
        self.inner.next_frame().await
    }

    fn close(&self) {
        self.inner.close();
    }
}
