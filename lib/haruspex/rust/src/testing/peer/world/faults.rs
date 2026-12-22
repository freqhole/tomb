use std::io;

use async_trait::async_trait;
use serde_json::Value;

use crate::{
    identity::PeerKey,
    peer::{Cancel, DialError, Stream, StreamHandler, Transport},
};

use super::super::Sends;

pub(super) struct Outgoing<T> {
    pub transport: T,
    pub sends: Option<Sends>,
}

struct AlterFrame(Box<dyn Stream>, Sends);

#[async_trait]
impl<T: Transport> Transport for Outgoing<T> {
    fn self_key(&self) -> &PeerKey {
        self.transport.self_key()
    }

    async fn dial(&self, to: &PeerKey) -> Result<Box<dyn Stream>, DialError> {
        let stream = self.transport.dial(to).await?;
        match self.sends {
            Some(mode @ (Sends::Unsigned | Sends::TamperedDeadline)) => {
                Ok(Box::new(AlterFrame(stream, mode)))
            }
            _ => Ok(stream),
        }
    }

    fn on_stream(&self, handler: StreamHandler) -> Cancel {
        self.transport.on_stream(handler)
    }
}

#[async_trait]
impl Stream for AlterFrame {
    async fn send(&self, frame: Vec<u8>) -> io::Result<()> {
        let mut message: Value = serde_json::from_slice(&frame)?;
        if let Some(body) = message.as_object_mut() {
            match self.1 {
                Sends::Unsigned => {
                    body.remove("signature");
                }
                Sends::TamperedDeadline => {
                    for field in ["expiresAt", "requestDeadline"] {
                        if let Some(at) = body.get(field).and_then(Value::as_i64) {
                            body.insert(field.to_owned(), Value::from(at + 30 * 86_400_000));
                        }
                    }
                }
                Sends::VouchedClaim => {}
            }
        }
        self.0.send(serde_json::to_vec(&message)?).await
    }

    async fn next_frame(&self) -> io::Result<Option<Vec<u8>>> {
        self.0.next_frame().await
    }

    fn close(&self) {
        self.0.close();
    }
}
