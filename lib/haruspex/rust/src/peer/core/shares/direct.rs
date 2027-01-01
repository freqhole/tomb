use async_trait::async_trait;

use crate::{
    identity::{
        signing::{base64url_decode, base64url_encode},
        PeerKey,
    },
    inbox::{
        inbox_deterministic_id, DeliveryStatus, InboxDeliveryError, InboxDeliveryPort,
        InboxItemDelivery,
    },
    peer::Stream,
    protocol::{
        negotiate, BrowseCapability, Capabilities, CoreMessage, RelayMessage, RelayWireItem,
        INBOX_FEATURE, INBOX_ITEM_KIND, INBOX_VERSION, MAX_RELAY_PAYLOAD_BYTES,
    },
    record::canonical_json,
    social::Reachability,
};

use super::{
    super::{frame, relay, Context, PeerError},
    ShareFailure,
};

pub(super) struct DirectInboxDelivery<'a>(pub(super) &'a Context);

#[async_trait]
impl InboxDeliveryPort for DirectInboxDelivery<'_> {
    async fn deliver(
        &self,
        item: &InboxItemDelivery,
        recipient: &PeerKey,
    ) -> Result<DeliveryStatus, InboxDeliveryError> {
        let mut connection = None;
        let mut awaiting_reply = false;
        match self
            .0
            .with_deadline(async {
                Ok(deliver(
                    self.0,
                    item,
                    recipient,
                    &mut connection,
                    &mut awaiting_reply,
                )
                .await)
            })
            .await
        {
            Ok(result) => result,
            Err(_) => {
                if let (true, Some(stream)) = (awaiting_reply, &connection) {
                    stream.0.close_stale();
                }
                Err(InboxDeliveryError::TransportUnavailable)
            }
        }
    }
}

async fn deliver(
    ctx: &Context,
    item: &InboxItemDelivery,
    recipient: &PeerKey,
    connection: &mut Option<Close>,
    awaiting_reply: &mut bool,
) -> Result<DeliveryStatus, InboxDeliveryError> {
    use InboxDeliveryError::*;
    if !matches!(item.to.as_slice(), [to] if to == recipient) || &item.from != ctx.key() {
        return Err(InvalidItem);
    }
    if matches!(ctx.state.lock().await.reachability, Reachability::Nobody) {
        return Err(TransportUnavailable);
    }
    let id = inbox_deterministic_id(&item.from, &item.kind, &item.source_item_id)
        .map_err(|_| InvalidItem)?;
    let json = canonical_json(&serde_json::to_value(item).map_err(|_| Serialization)?)
        .map_err(|_| Serialization)?;
    if json.len() > MAX_RELAY_PAYLOAD_BYTES {
        return Err(TooLarge);
    }
    let payload = relay::encode(&RelayMessage::Items {
        v: 1,
        items: vec![RelayWireItem {
            id: id.clone(),
            kind: INBOX_ITEM_KIND.into(),
            payload: base64url_encode(json.as_bytes()),
            suite: None,
            slot: None,
            remaining_ttl_ms: None,
        }],
    })
    .map_err(|_| Serialization)?;
    let mut capabilities =
        Capabilities::new(BrowseCapability::Knock).with_feature(INBOX_FEATURE, INBOX_VERSION);
    capabilities.agent = ctx.options.agent.clone();
    let hello = frame::encode(&CoreMessage::Hello {
        v: 1,
        node_id: ctx.key().canonical_text().map_err(|_| InvalidItem)?,
        username: None,
        avatar_blob_id: None,
        capabilities: capabilities.clone(),
    })
    .map_err(|_| Serialization)?;
    let stream = connection.insert(Close(
        ctx.dial_identity(recipient)
            .await
            .map_err(|_| TransportUnavailable)?,
    ));
    stream
        .0
        .send(hello)
        .await
        .map_err(|_| TransportUnavailable)?;
    let frame::WireMessage::Core(reply) = next_reply(stream.0.as_ref(), awaiting_reply).await?
    else {
        return Err(UnsupportedFeature);
    };
    let CoreMessage::HelloOk {
        v: 1,
        node_id,
        capabilities: remote,
        ..
    } = *reply
    else {
        return Err(UnsupportedFeature);
    };
    if PeerKey::parse(&node_id).as_ref().ok() != Some(recipient)
        || negotiate(Some(&capabilities.features), Some(&remote.features)).supports(INBOX_FEATURE)
            != Some(INBOX_VERSION)
    {
        return Err(UnsupportedFeature);
    }
    ctx.observe_version(recipient, &remote);
    if ctx
        .refuses_version(recipient, INBOX_ITEM_KIND, stream.0.as_ref(), false)
        .await
    {
        return Err(UnsupportedFeature);
    }
    stream
        .0
        .send(payload)
        .await
        .map_err(|_| TransportUnavailable)?;
    match next_reply(stream.0.as_ref(), awaiting_reply).await? {
        frame::WireMessage::Relay(RelayMessage::Taken { v: 1, ids }) if ids == [id] => {
            Ok(DeliveryStatus::Delivered)
        }
        frame::WireMessage::Core(error) => match *error {
            CoreMessage::Error { v: 1, code, .. } => Err(match code.as_str() {
                "expired" => Expired,
                "not_a_friend" => NotAFriend,
                "invalid_share" => InvalidItem,
                "failed" => ReceiveFailed,
                _ => TransportUnavailable,
            }),
            _ => Err(TransportUnavailable),
        },
        _ => Err(TransportUnavailable),
    }
}

async fn next_reply(
    stream: &dyn Stream,
    awaiting_reply: &mut bool,
) -> Result<frame::WireMessage, InboxDeliveryError> {
    *awaiting_reply = true;
    let result = stream.next_frame().await;
    *awaiting_reply = false;
    let bytes = result
        .map_err(|_| InboxDeliveryError::TransportUnavailable)?
        .ok_or(InboxDeliveryError::TransportUnavailable)?;
    frame::decode_wire(&bytes).map_err(|_| InboxDeliveryError::TransportUnavailable)
}

struct Close(Box<dyn Stream>);

impl Drop for Close {
    fn drop(&mut self) {
        self.0.close();
    }
}

impl Context {
    pub(in crate::peer::core) async fn answer_share(
        &self,
        from: &PeerKey,
        stream: &dyn Stream,
        message: RelayMessage,
    ) -> Result<(), PeerError> {
        let accepted = async {
            let RelayMessage::Items { v: 1, items } = message else {
                return Err(ShareFailure::InvalidShare);
            };
            let [wire] = items.as_slice() else {
                return Err(ShareFailure::InvalidShare);
            };
            if wire.kind != INBOX_ITEM_KIND
                || wire.suite.is_some()
                || wire.slot.is_some()
                || wire.remaining_ttl_ms.is_some()
            {
                return Err(ShareFailure::InvalidShare);
            }
            let item: InboxItemDelivery = base64url_decode(&wire.payload)
                .and_then(|bytes| serde_json::from_slice(&bytes).ok())
                .ok_or(ShareFailure::InvalidShare)?;
            let id = inbox_deterministic_id(from, &item.kind, &item.source_item_id)
                .map_err(|_| ShareFailure::InvalidShare)?;
            if wire.id != id {
                return Err(ShareFailure::InvalidShare);
            }
            if item.kind == super::APP_ADDED {
                self.receive_app_added(from, item).await?;
            } else {
                self.receive_share(from, item).await?;
            }
            Ok(id)
        }
        .await;
        // relay-taken is an intake receipt only here, never in the relay item dispatcher.
        let reply = match accepted {
            Ok(id) => relay::encode(&RelayMessage::Taken {
                v: 1,
                ids: vec![id],
            })?,
            Err(error) => frame::encode(&CoreMessage::Error {
                v: 1,
                code: error.code().into(),
                message: error.to_string(),
            })?,
        };
        stream.send(reply).await?;
        Ok(())
    }
}
