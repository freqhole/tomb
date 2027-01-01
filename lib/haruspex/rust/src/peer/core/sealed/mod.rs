//! the sealed service: the io half of sealed chat. it reads `devices.active(identity)` into the
//! seal, trades ticket bundles over `haruspex:seal-tickets` with any device the seal holds none
//! of, opens `haruspex:mls` items that arrive direct or from a relay, runs the seal's clock, and
//! carries what the seal puts. every decision stays in the seal; this only moves bytes. remove
//! with this directory and the `sealed` lines in `core/mod.rs`, `inbound.rs`, `frame.rs`,
//! `relay/mod.rs`, `timers.rs`, `devices/mod.rs` and `chat/send.rs`.

mod carrier;

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, Weak},
};

use serde_json::Value;
use tokio::sync::Mutex as AsyncMutex;

use crate::{
    identity::{signing::base64url_decode, PeerKey},
    peer::Stream,
    protocol::{
        encode_with_registry, Capabilities, CoreMessage, RegisteredMessage, RelayWireItem,
        SealTicketsMessage, SEAL_TICKETS_FEATURE, SEAL_TICKETS_KINDS, SEAL_TICKETS_VERSION,
    },
    social::check_ticket_bundles,
};

use super::{
    chat::{carry_all, wire_item},
    frame::{self, WireMessage},
    Context, PeerError,
};

pub(super) use carrier::carrier;

#[derive(Default)]
pub(super) struct TicketExchanges(Mutex<HashMap<PeerKey, Weak<AsyncMutex<()>>>>);

impl TicketExchanges {
    fn for_device(&self, device: &PeerKey) -> Arc<AsyncMutex<()>> {
        let mut exchanges = self.0.lock().unwrap();
        exchanges.retain(|_, exchange| exchange.strong_count() != 0);
        if let Some(exchange) = exchanges.get(device).and_then(Weak::upgrade) {
            return exchange;
        }
        let exchange = Arc::new(AsyncMutex::new(()));
        exchanges.insert(device.clone(), Arc::downgrade(&exchange));
        exchange
    }
}

/// whether a hello's features agree on the ticket exchange (and so on direct sealed items).
pub(super) fn agrees(capabilities: &Capabilities) -> bool {
    capabilities.features.get(SEAL_TICKETS_FEATURE) == Some(&SEAL_TICKETS_VERSION)
}

/// learns `identity`'s active devices and trades tickets with each one the seal lacks; this
/// identity's own devices are learned (and traded with) first, so a thread never leaves out a
/// sibling.
pub(super) async fn sync(ctx: &Context, identity: &PeerKey) {
    let Some(chat) = ctx.options.chat.as_ref() else {
        return;
    };
    if !known(ctx, identity).await {
        return;
    }
    let mut owners = vec![ctx.key()];
    if identity != ctx.key() {
        owners.push(identity);
    }
    let me = ctx.options.signer.key();
    for owner in owners {
        let Some(devices) = learn_devices(ctx, owner).await else {
            return;
        };
        let lacking = chat.seal.lacking(&devices).await;
        for device in lacking {
            if &device == me || &device == ctx.options.transport.self_key() {
                continue;
            }
            // an inbound hello can schedule sync while a ticket exchange is already underway.
            let pending = ctx.chat.ticket_exchanges.for_device(&device);
            let _guard = pending.lock().await;
            if chat
                .seal
                .lacking(std::slice::from_ref(&device))
                .await
                .is_empty()
            {
                continue;
            }
            if let Err(error) = ctx.with_deadline(exchange(ctx, owner, &device)).await {
                tracing::debug!(%error, "seal tickets device unavailable");
            }
        }
    }
}

/// hands `identity`'s active devices to the seal and carries what it puts.
async fn learn_devices(ctx: &Context, identity: &PeerKey) -> Option<Vec<PeerKey>> {
    let chat = ctx.options.chat.as_ref()?;
    let devices = match ctx.active_devices(identity).await {
        Ok(devices) => devices,
        Err(error) => {
            ctx.finding("sealed_sync_failed", error);
            return None;
        }
    };
    let now = ctx.options.clock.now();
    let output = chat.seal.learn(identity, &devices, Vec::new(), now).await;
    settle_output(ctx, chat, output, now).await;
    Some(devices)
}

/// applies what a seal call opened and carries what it puts; a chat that fails to apply is a
/// finding, the rest still go.
async fn settle_output(
    ctx: &Context,
    chat: &super::chat::PeerChatOptions,
    output: super::chat::SealOutput,
    now: crate::social::UnixMillis,
) {
    if let Err(error) = super::chat::settle(ctx, chat, output, now).await {
        ctx.finding("sealed_chat_apply_failed", error);
    }
}

/// syncs `identity` in the background (its device set changed, or one of its devices said hello).
pub(super) fn start_sync(ctx: &Context, identity: &PeerKey) {
    if ctx.options.chat.is_none() {
        return;
    }
    let weak = ctx.weak.clone();
    let identity = identity.clone();
    ctx.tasks.lock().unwrap().spawn_on(
        async move {
            if let Some(ctx) = weak.upgrade() {
                let _changed = ctx.changed_on_return();
                sync(&ctx, &identity).await;
            }
        },
        &ctx.runtime,
    );
}

/// the seal's clock: syncs this identity and each friend, then carries what the tick puts.
pub(super) async fn tick(ctx: &Context) -> Result<(), PeerError> {
    let Some(chat) = ctx.options.chat.as_ref() else {
        return Ok(());
    };
    // an empty scope loads no edges: the friends come from the peers this device knows.
    let known = ctx.state.lock().await.known.clone();
    let social = ctx.read(ctx.scope(known.iter())).await?;
    let friends: Vec<PeerKey> = social
        .edges
        .iter()
        .filter(|edge| edge.deleted_at.is_none() && super::limits::is_friend(edge))
        .filter_map(|edge| edge.peer_key.clone())
        .collect();
    for identity in std::iter::once(ctx.key()).chain(&friends) {
        sync(ctx, identity).await;
    }
    let now = ctx.options.clock.now();
    let output = chat.seal.tick(now).await;
    settle_output(ctx, chat, output, now).await;
    Ok(())
}

/// one `haruspex:mls` item, direct or from a relay; true when the seal is done with it.
pub(super) async fn receive(ctx: &Context, item: &RelayWireItem) -> bool {
    let me = ctx.options.signer.key().canonical_text().ok();
    let sealed = me
        .zip(base64url_decode(&item.payload))
        .and_then(|(me, payload)| {
            let suite = item.suite.as_deref()?;
            wire_item(&item.kind, suite, &me, item.slot.as_deref(), &payload)
        });
    let Some(sealed) = sealed else {
        ctx.finding(
            "sealed_item_invalid",
            "a sealed item that does not parse was dropped",
        );
        return true;
    };
    super::chat::receive(ctx, &sealed).await.unwrap_or(false)
}

/// seals `body` for `to` after a sync and carries it; the harness's way to put content a peer
/// would not write (an id, a time) on the wire.
#[cfg(feature = "test-utils")]
pub(super) async fn send_content(
    ctx: &Context,
    to: &PeerKey,
    content_type: &str,
    body: &[u8],
) -> Result<(), String> {
    let chat = ctx.options.chat.as_ref().ok_or("chat is not configured")?;
    sync(ctx, to).await;
    let now = ctx.options.clock.now();
    let sealed = chat.seal.seal(to, content_type, body, now).await?;
    carry_all(ctx, chat, sealed).await;
    Ok(())
}

/// answers one ticket frame from `device` of `from`; only a friend or a sibling is answered,
/// anyone else's stream is closed so its dialer does not wait.
pub(super) async fn answer(
    ctx: &Context,
    from: &PeerKey,
    device: &PeerKey,
    stream: &dyn Stream,
    message: SealTicketsMessage,
) -> Result<(), PeerError> {
    match message {
        _ if !known(ctx, from).await => {
            stream.close();
            Ok(())
        }
        SealTicketsMessage::Offer { bundles, .. } => learn(ctx, from, bundles).await,
        SealTicketsMessage::Request { .. } => Ok(stream.send(offer(ctx, device).await?).await?),
    }
}

/// this identity or a friend: the only ones the seal learns devices and tickets of.
async fn known(ctx: &Context, identity: &PeerKey) -> bool {
    if identity == ctx.key() {
        return true;
    }
    match ctx.read(ctx.scope([identity])).await {
        Ok(social) => {
            super::limits::live_edge(&social, identity).is_some_and(super::limits::is_friend)
        }
        Err(_) => false,
    }
}

/// this device's offer for the peer device `to`: tickets issued to it alone.
async fn offer(ctx: &Context, to: &PeerKey) -> Result<Vec<u8>, PeerError> {
    let bundles = match ctx.options.chat.as_ref() {
        Some(chat) => chat.seal.offer(to, ctx.options.clock.now()).await,
        None => Vec::new(),
    };
    encode(SealTicketsMessage::Offer {
        v: SEAL_TICKETS_VERSION,
        bundles,
    })
}

fn encode(message: SealTicketsMessage) -> Result<Vec<u8>, PeerError> {
    Ok(frame::encode(&encode_with_registry(
        &RegisteredMessage::Registered(message),
        SEAL_TICKETS_KINDS,
    )?)?)
}

/// keeps the bundles that pass the carrier check: from `identity`, for a device it proved.
async fn learn(ctx: &Context, identity: &PeerKey, bundles: Vec<Value>) -> Result<(), PeerError> {
    let Some(chat) = ctx.options.chat.as_ref() else {
        return Ok(());
    };
    let devices = ctx.active_devices(identity).await?;
    let proven: Vec<String> = devices
        .iter()
        .filter_map(|device| device.canonical_text().ok())
        .collect();
    let sender = identity
        .canonical_text()
        .map_err(|_| PeerError::Invalid("invalid identity key"))?;
    let checked = check_ticket_bundles(Some(&Value::Array(bundles)), &sender, &proven);
    if !checked.refused.is_empty() {
        ctx.finding(
            "seal_tickets_refused",
            format!("{} ticket bundles were refused", checked.refused.len()),
        );
    }
    let now = ctx.options.clock.now();
    let output = chat
        .seal
        .learn(identity, &devices, checked.accepted, now)
        .await;
    settle_output(ctx, chat, output, now).await;
    Ok(())
}

/// a stream closed when dropped, so an early return cannot leave it open.
struct Close(Box<dyn Stream>);

impl Drop for Close {
    fn drop(&mut self) {
        self.0.close();
    }
}

/// dials `device` and says hello; the stream when both sides agree on the ticket exchange.
async fn greet<'a>(
    ctx: &Context,
    identity: &PeerKey,
    device: &PeerKey,
    connection: &'a mut Option<Close>,
) -> Result<Option<&'a Close>, PeerError> {
    let stream = connection.insert(Close(ctx.dial_friend(device, identity).await?));
    let hello = CoreMessage::Hello {
        v: 1,
        node_id: ctx
            .key()
            .canonical_text()
            .map_err(|_| PeerError::Invalid("invalid local key"))?,
        username: None,
        avatar_blob_id: None,
        capabilities: super::relay::local_capabilities(ctx),
    };
    stream.0.send(frame::encode(&hello)?).await?;
    let Some(reply) = stream.0.next_frame().await? else {
        return Ok(None);
    };
    let agreed = matches!(frame::decode_wire(&reply)?, WireMessage::Core(message)
        if matches!(message.as_ref(), CoreMessage::HelloOk { capabilities, .. } if agrees(capabilities)));
    Ok(agreed.then_some(stream))
}

/// offers this device's tickets to `device` and asks for its own.
async fn exchange(ctx: &Context, identity: &PeerKey, device: &PeerKey) -> Result<(), PeerError> {
    let mut connection = None;
    let Some(stream) = greet(ctx, identity, device, &mut connection).await? else {
        return Ok(());
    };
    stream.0.send(offer(ctx, device).await?).await?;
    let request = SealTicketsMessage::Request {
        v: SEAL_TICKETS_VERSION,
        devices: Vec::new(),
    };
    stream.0.send(encode(request)?).await?;
    let Some(reply) = stream.0.next_frame().await? else {
        return Ok(());
    };
    drop(connection);
    if let WireMessage::SealTickets(SealTicketsMessage::Offer { bundles, .. }) =
        frame::decode_wire(&reply)?
    {
        learn(ctx, identity, bundles).await?;
    }
    Ok(())
}
