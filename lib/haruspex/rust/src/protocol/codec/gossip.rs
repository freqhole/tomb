use std::convert::Infallible;

use serde::de::Error as _;
use serde_json::Value;

use super::{frame_json, CodecError};
use crate::protocol::{
    decode_with_registry, drop_unsupported_digest_entries, CoreMessage, KindEntry, RegisteredKind,
    RegisteredMessage,
};

/// a validated raw digest, with unsupported authorizing entries already removed.
#[derive(Debug, Clone, PartialEq)]
pub struct GossipDigestSidecar {
    raw: Value,
    dropped_entries: usize,
}

impl GossipDigestSidecar {
    /// validate an outbound digest without discarding any entries.
    pub fn from_value(raw: Value) -> Result<Self, serde_json::Error> {
        let (_, sidecar) = decode_with_gossip::<Infallible>(raw, &[])?;
        let sidecar = sidecar.ok_or_else(|| serde_json::Error::custom("expected gossip digest"))?;
        if sidecar.dropped_entries != 0 {
            return Err(serde_json::Error::custom(
                "gossip digest contains unsupported authorizing entries",
            ));
        }
        Ok(sidecar)
    }

    pub fn as_value(&self) -> &Value {
        &self.raw
    }

    pub fn into_value(self) -> Value {
        self.raw
    }

    pub fn dropped_entries(&self) -> usize {
        self.dropped_entries
    }
}

fn decode_with_gossip<M: RegisteredKind>(
    raw: Value,
    additional: &[KindEntry<M>],
) -> Result<(RegisteredMessage<M>, Option<GossipDigestSidecar>), serde_json::Error> {
    let message = decode_with_registry(raw.clone(), additional)?;
    let sidecar = if matches!(
        &message,
        RegisteredMessage::Core(CoreMessage::GossipDigest { .. })
    ) {
        let mut raw = raw;
        let dropped_entries = raw
            .as_object_mut()
            .map(drop_unsupported_digest_entries)
            .unwrap_or_default();
        Some(GossipDigestSidecar {
            raw,
            dropped_entries,
        })
    } else {
        None
    };
    Ok((message, sidecar))
}

pub(crate) fn decode_message_with_gossip<M>(
    bytes: &[u8],
    additional: &[KindEntry<M>],
) -> Result<(RegisteredMessage<M>, Option<GossipDigestSidecar>), CodecError>
where
    M: RegisteredKind,
{
    let raw = serde_json::from_slice(bytes)?;
    Ok(decode_with_gossip(raw, additional)?)
}

/// frame the validated raw digest without reserializing its typed entries.
pub fn encode_gossip_digest(sidecar: &GossipDigestSidecar) -> Result<Vec<u8>, CodecError> {
    frame_json(serde_json::to_vec(sidecar.as_value())?)
}

pub async fn write_gossip_digest<W: tokio::io::AsyncWrite + Unpin>(
    writer: &mut W,
    sidecar: &GossipDigestSidecar,
) -> Result<(), CodecError> {
    use tokio::io::AsyncWriteExt;
    writer.write_all(&encode_gossip_digest(sidecar)?).await?;
    Ok(())
}
