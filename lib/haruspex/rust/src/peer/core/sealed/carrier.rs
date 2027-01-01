//! the carrier a peer's sealed items leave by when the host gives none: straight to the device
//! when it answers and agrees on the ticket exchange, else handed to the peer's relays.

use std::sync::{Arc, Weak};

use async_trait::async_trait;

use crate::{
    identity::PeerKey,
    protocol::{RelayMessage, RelayWireItem},
    relay::{relay_kind, RelayTarget},
    seal::{HeldItem, MLS_KIND},
};

use super::{
    super::{
        chat::{unframe, CarrierReceipt, ChatCarrierEnvelope, CiphertextCarrier},
        frame::{self, WireMessage},
        relay::{self, hand_off_item, PreparedItem},
        Context, PeerError,
    },
    greet, Close,
};

struct WireCarrier(Weak<Context>);

pub(in crate::peer::core) fn carrier(ctx: &Context) -> Arc<dyn CiphertextCarrier> {
    Arc::new(WireCarrier(ctx.weak.clone()))
}

#[async_trait]
impl CiphertextCarrier for WireCarrier {
    async fn deliver(&self, envelope: &ChatCarrierEnvelope) -> Result<CarrierReceipt, String> {
        let ctx = self.0.upgrade().ok_or("the peer is closed")?;
        let item = unframe(envelope.sealed.as_bytes(), 0).ok_or("a malformed sealed item")?;
        let device = PeerKey::parse(&envelope.device).map_err(|error| error.to_string())?;
        let mut connection = None;
        let result = ctx
            .with_deadline(async {
                Ok(direct(&ctx, &envelope.to, &device, &item, &mut connection).await)
            })
            .await;
        let result = match result {
            Ok(result) => result,
            Err(error) => {
                if let Some(stream) = &connection {
                    stream.0.close_stale();
                }
                Err(error)
            }
        };
        drop(connection);
        match result {
            Ok(true) => return Ok(CarrierReceipt::Delivered),
            Ok(false) => {}
            Err(error) => tracing::debug!(%error, "sealed item device unavailable"),
        }
        let prepared = PreparedItem {
            ttl_ms: relay_kind(MLS_KIND)
                .and_then(|row| row.caps.default_ttl_ms)
                .unwrap_or_default(),
            kind: item.kind,
            suite: item.suite,
            target: RelayTarget::Peer(device),
            slot: item.slot,
            app: None,
            payload: item.payload,
            proof: None,
        };
        match hand_off_item(&ctx, &prepared).await {
            Ok(apps) if apps.is_empty() => Err("no device or relay took the item".into()),
            Ok(apps) => Ok(CarrierReceipt::Held(apps)),
            Err(error) => Err(error.to_string()),
        }
    }
}

/// hands the item to the device itself; true once the device answered for it (an item it keeps
/// to open later, after a commit it has not seen, is still the device's).
async fn direct(
    ctx: &Context,
    identity: &PeerKey,
    device: &PeerKey,
    item: &HeldItem,
    connection: &mut Option<Close>,
) -> Result<bool, PeerError> {
    let Some(stream) = greet(ctx, identity, device, connection).await? else {
        return Ok(false);
    };
    let message = RelayMessage::Items {
        v: 1,
        items: vec![RelayWireItem {
            id: item.id.clone(),
            kind: item.kind.clone(),
            payload: crate::identity::signing::base64url_encode(&item.payload),
            suite: Some(item.suite.clone()),
            slot: item.slot.clone(),
            remaining_ttl_ms: None,
        }],
    };
    stream.0.send(relay::encode(&message)?).await?;
    let reply = stream.0.next_frame().await?;
    let decoded = reply.as_deref().map(frame::decode_wire).transpose()?;
    Ok(direct_receipt(decoded.as_ref(), &item.id))
}

fn direct_receipt(reply: Option<&WireMessage>, item_id: &str) -> bool {
    matches!(
        reply,
        Some(WireMessage::Relay(RelayMessage::Taken { ids, .. }))
            if ids.iter().any(|taken| taken == item_id)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn taken(ids: &[&str]) -> WireMessage {
        WireMessage::Relay(RelayMessage::Taken {
            v: 1,
            ids: ids.iter().map(|id| (*id).to_owned()).collect(),
        })
    }

    #[test]
    fn a_closed_stream_is_not_a_direct_delivery_receipt() {
        assert!(!direct_receipt(None, "ciphertext-id"));
    }

    #[test]
    fn a_taken_receipt_must_name_the_ciphertext() {
        assert!(!direct_receipt(
            Some(&taken(&["different-item"])),
            "ciphertext-id"
        ));
    }

    #[test]
    fn a_taken_receipt_for_the_ciphertext_confirms_direct_delivery() {
        assert!(direct_receipt(
            Some(&taken(&["ciphertext-id"])),
            "ciphertext-id"
        ));
    }
}
