use std::collections::{BTreeMap, HashSet};

use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::{
    devices::DeviceOp,
    identity::{signing::base64url_decode, PeerKey},
    protocol::codec::FriendSignature,
    protocol::{
        encode_with_registry, kinds::avatar, BrowseCapability, Capabilities, CoreMessage,
        RegisteredMessage, RelayAckReason, RelayAckResult, RelayMessage, RelayWireItem,
        GROUPS_FEATURE, GROUPS_VERSION, MAX_RELAY_BATCH, MAX_RELAY_PAYLOAD_BYTES,
        RELAY_ITEMS_FEATURE, RELAY_ITEMS_VERSION, RELAY_ITEM_KINDS,
    },
    relay::{relay_item_id, RelayHoldFor, RelayItem, RelayPolicy, RelayPutResult, RelayRefusal},
    social::{
        decision_ids_for, Caller, FriendOutcome, FriendOutcomeProfile, FriendRequestOutcomeEvent,
        IncomingFriendRequest, Introduction, OriginProofError, Reachability, RelayDelivery,
        RelayEvent, RelayOriginBinding, RequestId, RequestSource, SignedOriginVerifier,
        SocialError, SocialScope, SocialSnapshot, UnixMillis, MAX_UNIX_MILLIS,
    },
};

use super::{
    frame::{decode_wire as decode, encode as encode_frame, WireMessage},
    Context, PeerError, PeerRelayOptions,
};

pub(super) const MAX_RELAYS: usize = 3;
const WATCH_MS: i64 = 60_000;
pub(super) const RELAY_PULL_FEATURE: &str = "relay-pull";
const OUTBOX_POLICY: RelayPolicy = RelayPolicy {
    hold_for: RelayHoldFor::Friends,
    max_items: u64::MAX,
    max_per_peer: u64::MAX,
    max_per_target: u64::MAX,
    max_payload_bytes: u64::MAX,
    max_ttl_ms: u64::MAX,
};

#[derive(Deserialize)]
struct FriendPayload {
    statement: Value,
    signature: FriendSignature,
    #[serde(default)]
    authority: Option<Vec<DeviceOp>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RequestStatement {
    domain: String,
    from: PeerKey,
    to: PeerKey,
    request_id: String,
    sent_at: Option<UnixMillis>,
    expires_at: Option<UnixMillis>,
    introduction: RequestIntroduction,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RequestIntroduction {
    name: String,
    bio: Option<String>,
    accent: Option<i64>,
    message: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OutcomeStatement {
    domain: String,
    from: PeerKey,
    to: PeerKey,
    request_id: String,
    outcome: FriendOutcome,
    resolved_at: UnixMillis,
    request_deadline: Option<UnixMillis>,
    profile: Option<FriendOutcomeProfile>,
}

struct FriendItem {
    binding: RelayOriginBinding,
    signature: FriendSignature,
    authority: Option<Vec<DeviceOp>>,
}

pub(super) fn encode(message: &RelayMessage) -> Result<Vec<u8>, PeerError> {
    let value = encode_with_registry(
        &RegisteredMessage::Registered(message.clone()),
        RELAY_ITEM_KINDS,
    )?;
    Ok(encode_frame(&value)?)
}

fn encode_base64url(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut encoded = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let a = chunk[0];
        let b = chunk.get(1).copied().unwrap_or_default();
        let c = chunk.get(2).copied().unwrap_or_default();
        encoded.push(ALPHABET[(a >> 2) as usize] as char);
        encoded.push(ALPHABET[(((a & 3) << 4) | (b >> 4)) as usize] as char);
        if chunk.len() > 1 {
            encoded.push(ALPHABET[(((b & 15) << 2) | (c >> 6)) as usize] as char);
        }
        if chunk.len() > 2 {
            encoded.push(ALPHABET[(c & 63) as usize] as char);
        }
    }
    encoded
}

fn friend_kind(binding: &RelayOriginBinding) -> &'static str {
    match binding.event {
        RelayEvent::Request(_) => "haruspex:friend-request",
        RelayEvent::Outcome(_) => "haruspex:friend-outcome",
    }
}

fn friend_payload(
    binding: &RelayOriginBinding,
    signature: &FriendSignature,
    authority: Option<&[DeviceOp]>,
) -> Result<Vec<u8>, PeerError> {
    let statement = serde_json::from_slice(&crate::social::statement_bytes(binding)?)?;
    let mut payload = Map::from_iter([
        ("statement".to_owned(), statement),
        ("signature".to_owned(), serde_json::to_value(signature)?),
    ]);
    if let Some(authority) = authority {
        payload.insert("authority".to_owned(), serde_json::to_value(authority)?);
    }
    Ok(serde_json::to_vec(&Value::Object(payload))?)
}

fn read_friend_payload(
    kind: &str,
    bytes: &[u8],
    sender: &PeerKey,
    target: &PeerKey,
) -> Result<Option<FriendItem>, PeerError> {
    let Ok(payload) = serde_json::from_slice::<FriendPayload>(bytes) else {
        return Ok(None);
    };
    let statement = payload.statement.clone();
    let event = match kind {
        "haruspex:friend-request" => {
            let Ok(statement) = serde_json::from_value::<RequestStatement>(statement.clone())
            else {
                return Ok(None);
            };
            if statement.domain != crate::social::FRIEND_REQUEST_DOMAIN || &statement.to != target {
                return Ok(None);
            }
            let request_id = RequestId::new(statement.request_id).map_err(PeerError::Invalid)?;
            RelayEvent::Request(IncomingFriendRequest {
                request_id,
                from: statement.from,
                introduction: Introduction {
                    name: statement.introduction.name,
                    bio: statement.introduction.bio,
                    avatar: None,
                    accent: statement.introduction.accent,
                    message: statement.introduction.message,
                    via: None,
                    vouched_by: None,
                },
                sent_at: statement.sent_at,
                expires_at: statement.expires_at,
                relayed_by: Some(sender.clone()),
                source: RequestSource::Relayed,
            })
        }
        "haruspex:friend-outcome" => {
            let Ok(statement) = serde_json::from_value::<OutcomeStatement>(statement.clone())
            else {
                return Ok(None);
            };
            if statement.domain != crate::social::FRIEND_OUTCOME_DOMAIN || &statement.to != target {
                return Ok(None);
            }
            RelayEvent::Outcome(FriendRequestOutcomeEvent {
                request_id: RequestId::new(statement.request_id).map_err(PeerError::Invalid)?,
                from: statement.from.clone(),
                resolved_by: statement.from,
                outcome: statement.outcome,
                resolved_at: statement.resolved_at,
                request_deadline: statement.request_deadline,
                profile: statement.profile,
            })
        }
        _ => return Ok(None),
    };
    let binding = RelayOriginBinding::new(sender.clone(), target.clone(), event);
    if crate::record::canonical_json(&payload.statement)?.as_bytes()
        != crate::social::statement_bytes(&binding)?.as_slice()
    {
        return Ok(None);
    }
    Ok(Some(FriendItem {
        binding,
        signature: payload.signature,
        authority: payload.authority,
    }))
}

fn evidence(item: &FriendItem) -> Result<Vec<u8>, PeerError> {
    match item
        .authority
        .as_deref()
        .filter(|authority| !authority.is_empty())
    {
        Some(authority) => Ok(serde_json::to_vec(&json!({
            "signature": &item.signature,
            "authority": authority,
        }))?),
        None => Ok(serde_json::to_vec(&item.signature)?),
    }
}

fn event_peer(event: &RelayEvent) -> &PeerKey {
    match event {
        RelayEvent::Request(request) => &request.from,
        RelayEvent::Outcome(outcome) => &outcome.from,
    }
}

fn event_request_id(event: &RelayEvent) -> &str {
    match event {
        RelayEvent::Request(request) => request.request_id.as_str(),
        RelayEvent::Outcome(outcome) => outcome.request_id.as_str(),
    }
}

fn request_deadline(event: &RelayEvent) -> Option<UnixMillis> {
    match event {
        RelayEvent::Request(request) => request.expires_at,
        RelayEvent::Outcome(outcome) => outcome.request_deadline,
    }
}

fn refused(reason: RelayRefusal) -> RelayAckReason {
    match reason {
        RelayRefusal::NotAFriend => RelayAckReason::NotAFriend,
        RelayRefusal::PolicyOff => RelayAckReason::PolicyOff,
        RelayRefusal::TooLarge => RelayAckReason::TooLarge,
        RelayRefusal::Expired => RelayAckReason::Expired,
        RelayRefusal::Full => RelayAckReason::Full,
        RelayRefusal::TooManyFromPeer => RelayAckReason::TooManyFromPeer,
        RelayRefusal::TooManyForTarget => RelayAckReason::TooManyForTarget,
    }
}

fn live_friend(snapshot: &SocialSnapshot, peer: &PeerKey) -> bool {
    snapshot.edges.iter().any(|edge| {
        edge.deleted_at.is_none()
            && edge.peer_key.as_ref() == Some(peer)
            && matches!(
                edge.status,
                crate::friend::FriendStatus::Accepted | crate::friend::FriendStatus::Allowed
            )
    })
}

fn peer_scope<'a>(ctx: &Context, peers: impl IntoIterator<Item = &'a PeerKey>) -> SocialScope {
    ctx.scope(peers)
}

fn relay_options(ctx: &Context) -> Option<&PeerRelayOptions> {
    ctx.options.relay.as_ref()
}

pub(super) async fn hold(
    ctx: &Context,
    from: &PeerKey,
    kind: String,
    target_text: String,
    payload_text: String,
) -> Result<Option<RelayMessage>, PeerError> {
    let Some(options) = relay_options(ctx) else {
        return Ok(None);
    };
    let payload = base64url_decode(&payload_text)
        .ok_or(PeerError::Invalid("relay payload is not valid base64url"))?;
    let id = relay_item_id(&kind, &payload);
    let target = match PeerKey::parse(&target_text) {
        Ok(target) => target,
        Err(_) => {
            return Ok(Some(RelayMessage::Ack {
                v: 1,
                id,
                result: RelayAckResult::Refused,
                reason: Some(RelayAckReason::Invalid),
            }));
        }
    };
    let now = ctx.options.clock.now();
    let friend_kind = matches!(
        kind.as_str(),
        "haruspex:friend-request" | "haruspex:friend-outcome"
    );
    let mut author = from.clone();
    let mut expires_at = UnixMillis::new(
        now.get()
            .saturating_add(i64::try_from(options.policy.max_ttl_ms).unwrap_or(i64::MAX))
            .min(MAX_UNIX_MILLIS),
    )
    .map_err(PeerError::Invalid)?;
    if friend_kind {
        let Some(item) = read_friend_payload(&kind, &payload, from, &target)? else {
            ctx.finding(
                "friend_proof_invalid",
                "a held friend statement with invalid proof was dropped",
            );
            return Ok(None);
        };
        let proof = evidence(&item)?;
        if SignedOriginVerifier
            .verify_evidence(&proof, &item.binding, None, &[])
            .is_none()
        {
            ctx.finding(
                "friend_proof_invalid",
                "a held friend statement with invalid proof was dropped",
            );
            return Ok(None);
        }
        author = event_peer(&item.binding.event).clone();
        expires_at = request_deadline(&item.binding.event).unwrap_or(expires_at);
    }
    let refuse = |reason| {
        Some(RelayMessage::Ack {
            v: 1,
            id: id.clone(),
            result: RelayAckResult::Refused,
            reason: Some(reason),
        })
    };
    if options.policy.hold_for == RelayHoldFor::Nobody {
        return Ok(refuse(RelayAckReason::PolicyOff));
    }
    let sender = ctx.read(peer_scope(ctx, [from])).await?;
    if !live_friend(&sender, from) {
        return Ok(refuse(RelayAckReason::NotAFriend));
    }
    let item = RelayItem::new(kind, target, author, payload, expires_at, from.clone(), now);
    let result = options.store.put(&item, &options.policy).await?;
    let (result, reason) = match result {
        RelayPutResult::Stored => (RelayAckResult::Stored, None),
        RelayPutResult::Duplicate => (RelayAckResult::Duplicate, None),
        RelayPutResult::Refused { reason } => (RelayAckResult::Refused, Some(refused(reason))),
    };
    Ok(Some(RelayMessage::Ack {
        v: 1,
        id,
        result,
        reason,
    }))
}

pub(super) async fn receive_items(
    ctx: &std::sync::Arc<Context>,
    from: &PeerKey,
    items: &[RelayWireItem],
) -> Result<Vec<String>, PeerError> {
    let mut taken = Vec::new();
    for item in items {
        if !matches!(
            item.kind.as_str(),
            "haruspex:friend-request" | "haruspex:friend-outcome"
        ) {
            ctx.finding(
                "relay_item_unknown",
                format!("a held item of kind {} was dropped", item.kind),
            );
            taken.push(item.id.clone());
            continue;
        }
        let Some(bytes) = base64url_decode(&item.payload) else {
            ctx.finding(
                "friend_proof_invalid",
                "a held friend statement that does not parse was dropped",
            );
            continue;
        };
        let Some(parsed) = read_friend_payload(&item.kind, &bytes, from, ctx.key())? else {
            ctx.finding(
                "friend_proof_invalid",
                "a held friend statement that does not parse was dropped",
            );
            continue;
        };
        let author = event_peer(&parsed.binding.event).clone();
        let event_kind = match parsed.binding.event {
            RelayEvent::Request(_) => "incoming_friend_request",
            RelayEvent::Outcome(_) => "friend_request_outcome",
        };
        let ids = decision_ids_for(
            &ctx.options.ids.next("event"),
            event_kind,
            &author,
            event_request_id(&parsed.binding.event),
            None,
        )
        .map_err(PeerError::Invalid)?;
        let evidence = evidence(&parsed)?;
        let delivery = RelayDelivery::new(ctx.key().clone(), &evidence);
        let scope = peer_scope(ctx, [from, &author]);
        let result = match &parsed.binding.event {
            RelayEvent::Outcome(outcome) if &outcome.from == from => ctx
                .social()
                .receive_direct(
                    &scope,
                    from,
                    delivery,
                    parsed.binding.event.clone(),
                    ctx.options.clock.now(),
                    &ids,
                )
                .await
                .map(|(result, _)| result),
            _ => {
                crate::social::SocialRelayEngine::new(ctx.options.store.as_ref(), None)
                    .with_executor(ctx.as_ref())
                    .deliver(
                        &Caller::new(super::PEER_CORE_APP),
                        &scope,
                        from,
                        &delivery,
                        &parsed.binding.event,
                        ctx.options.clock.now(),
                        &ids,
                    )
                    .await
            }
        };
        match result {
            Err(SocialError::OriginProof(
                OriginProofError::Missing | OriginProofError::Invalid,
            )) => {
                ctx.finding(
                    "friend_proof_invalid",
                    "a held friend statement with invalid proof was dropped",
                );
            }
            Err(error) => {
                ctx.finding("relay_delivery_failed", error);
            }
            Ok(result) => {
                if result
                    .decision
                    .delta
                    .claim
                    .as_ref()
                    .is_some_and(|claim| claim.decision == "drop_expired")
                {
                    ctx.finding(
                        "friend_statement_expired",
                        "a statement past its signed deadline was dropped",
                    );
                }
                let mut state = ctx.state.lock().await;
                ctx.remember(&mut state, from.clone()).await?;
                ctx.remember(&mut state, author).await?;
                ctx.capture_local_change(&state).await;
                ctx.reconcile(&mut state).await?;
                taken.push(item.id.clone());
            }
        }
    }
    Ok(taken)
}

fn agreed_relay(features: &BTreeMap<String, u32>) -> bool {
    features
        .get(RELAY_ITEMS_FEATURE)
        .is_some_and(|version| *version >= RELAY_ITEMS_VERSION)
}

pub(super) async fn serve_target(
    ctx: &Context,
    peer: &PeerKey,
    device: &PeerKey,
    stream: &dyn super::super::Stream,
) -> Result<(), PeerError> {
    let Some(options) = relay_options(ctx) else {
        return Ok(());
    };
    let stored = super::settings::load(ctx.options.store.as_ref()).await?;
    let snapshot = ctx
        .read(peer_scope(
            ctx,
            stored.peers.iter().chain(std::iter::once(peer)),
        ))
        .await?;
    if !live_friend(&snapshot, peer) && !options.relays.contains(peer) {
        stream.close();
        return Ok(());
    }
    options.store.expire(ctx.options.clock.now()).await?;
    let mut held = options.store.for_target(peer, MAX_RELAY_BATCH).await?;
    if held.is_empty() {
        stream.close();
        return Ok(());
    }
    while !held.is_empty() {
        if !matches!(
            ctx.resolve_device(device).await?,
            super::devices::Sender::Friend(ref identity) if identity == peer
        ) {
            return Ok(());
        }
        let message = RelayMessage::Items {
            v: 1,
            items: held
                .iter()
                .map(|item| RelayWireItem {
                    id: item.id.clone(),
                    kind: item.kind.clone(),
                    payload: encode_base64url(&item.payload),
                })
                .collect(),
        };
        stream.send(encode(&message)?).await?;
        let Some(frame) = stream.next_frame().await? else {
            return Ok(());
        };
        let WireMessage::Relay(RelayMessage::Taken { ids, .. }) = decode(&frame)? else {
            return Ok(());
        };
        let taken: Vec<_> = held
            .iter()
            .filter(|item| ids.contains(&item.id))
            .map(|item| item.id.clone())
            .collect();
        if taken.is_empty() {
            return Ok(());
        }
        options.store.remove(&taken).await?;
        if taken.len() < held.len() {
            return Ok(());
        }
        held = options.store.for_target(peer, MAX_RELAY_BATCH).await?;
    }
    stream.close();
    Ok(())
}

pub(super) fn push_on_arrival(ctx: &Context, peer: &PeerKey, device: &PeerKey) {
    let weak = ctx.weak.clone();
    let peer = peer.clone();
    let device = device.clone();
    ctx.tasks.lock().unwrap().spawn_on(
        async move {
            let Some(ctx) = weak.upgrade() else { return };
            if !ctx.relay_pushes.lock().unwrap().insert(peer.clone()) {
                return;
            }
            let result = ctx.with_deadline(push_held(&ctx, &peer, &device)).await;
            ctx.relay_pushes.lock().unwrap().remove(&peer);
            if let Err(error) = result {
                ctx.finding("relay_delivery_failed", error);
            }
        },
        &ctx.runtime,
    );
}

async fn push_held(ctx: &Context, peer: &PeerKey, device: &PeerKey) -> Result<(), PeerError> {
    let Some(options) = relay_options(ctx) else {
        return Ok(());
    };
    if options.store.for_target(peer, 1).await?.is_empty()
        || !matches!(ctx.resolve_device(device).await?, super::devices::Sender::Friend(ref identity) if identity == peer)
    {
        return Ok(());
    }
    let stream = ctx.options.transport.dial(device).await?;
    // a timeout must close the stream before the transport drains its handlers.
    struct Close(Box<dyn super::super::Stream>);
    impl Drop for Close {
        fn drop(&mut self) {
            self.0.close();
        }
    }
    let stream = Close(stream);
    let hello = CoreMessage::Hello {
        v: 1,
        node_id: ctx
            .key()
            .canonical_text()
            .map_err(|_| PeerError::Invalid("invalid local key"))?,
        username: None,
        avatar_blob_id: None,
        capabilities: Capabilities::new(BrowseCapability::Knock)
            .with_feature(RELAY_ITEMS_FEATURE, RELAY_ITEMS_VERSION),
    };
    stream.0.send(encode_frame(&hello)?).await?;
    if let Some(frame) = stream.0.next_frame().await? {
        if matches!(decode(&frame)?, WireMessage::Core(message)
            if matches!(message.as_ref(), CoreMessage::HelloOk { capabilities, .. } if agreed_relay(&capabilities.features)))
        {
            serve_target(ctx, peer, device, stream.0.as_ref()).await?;
        }
    }
    Ok(())
}

pub(super) async fn hand_off(
    ctx: &Context,
    target: &PeerKey,
    binding: &RelayOriginBinding,
    signature: &FriendSignature,
    authority: Option<&[DeviceOp]>,
) -> Result<bool, PeerError> {
    let Some(options) = relay_options(ctx) else {
        return Ok(false);
    };
    let stored = super::settings::load(ctx.options.store.as_ref()).await?;
    let snapshot = ctx
        .read(peer_scope(
            ctx,
            stored.peers.iter().chain(std::iter::once(target)),
        ))
        .await?;
    let mut candidates = Vec::new();
    for peer in &options.relays {
        if peer != target && peer != ctx.key() && !candidates.contains(peer) {
            candidates.push(peer.clone());
        }
    }
    for edge in snapshot.edges.iter().filter(|edge| {
        edge.deleted_at.is_none()
            && matches!(
                edge.status,
                crate::friend::FriendStatus::Accepted | crate::friend::FriendStatus::Allowed
            )
    }) {
        if let Some(peer) = &edge.peer_key {
            if peer != target && peer != ctx.key() && !candidates.contains(peer) {
                candidates.push(peer.clone());
            }
        }
    }
    let payload = friend_payload(binding, signature, authority)?;
    if payload.len() > MAX_RELAY_PAYLOAD_BYTES {
        ctx.finding(
            "relay_payload_too_large",
            "the signed friend statement exceeds the relay payload limit",
        );
        return Ok(false);
    }
    let kind = friend_kind(binding);
    let target_text = target
        .canonical_text()
        .map_err(|_| PeerError::Invalid("invalid relay target"))?;
    let put = RelayMessage::Put {
        v: 1,
        kind: kind.to_owned(),
        target: target_text,
        payload: encode_base64url(&payload),
    };
    if matches!(&binding.event, RelayEvent::Outcome(_)) {
        let now = ctx.options.clock.now();
        let expires_at = request_deadline(&binding.event)
            .unwrap_or_else(|| UnixMillis::new(MAX_UNIX_MILLIS).expect("valid maximum timestamp"));
        let item = RelayItem::new(
            kind,
            target.clone(),
            ctx.key().clone(),
            payload.clone(),
            expires_at,
            ctx.key().clone(),
            now,
        );
        options.store.put(&item, &OUTBOX_POLICY).await?;
    }
    let mut accepted = 0;
    for relay in candidates.into_iter().take(MAX_RELAYS) {
        let avatar = if matches!(
            stored.reachability.unwrap_or(ctx.options.reachability),
            Reachability::Nobody
        ) {
            None
        } else {
            ctx.offered_avatar(&relay, &snapshot).await?
        };
        let stream = match ctx.dial_identity(&relay).await {
            Ok(stream) => stream,
            Err(PeerError::Dial(_)) => continue,
            Err(error) => return Err(error),
        };
        let result = async {
            let hello = CoreMessage::Hello {
                v: 1,
                node_id: ctx
                    .key()
                    .canonical_text()
                    .map_err(|_| PeerError::Invalid("invalid local key"))?,
                username: None,
                avatar_blob_id: avatar,
                capabilities: local_capabilities(ctx),
            };
            stream.send(encode_frame(&hello)?).await?;
            let Some(frame) = stream.next_frame().await? else {
                return Ok::<_, PeerError>(None);
            };
            let WireMessage::Core(message) = decode(&frame)? else {
                return Ok(None);
            };
            let CoreMessage::HelloOk {
                capabilities,
                avatar_blob_id,
                ..
            } = *message
            else {
                return Ok(None);
            };
            ctx.observe_version(&relay, &capabilities);
            ctx.observe_avatar_reply(&relay, &capabilities, avatar_blob_id);
            if !agreed_relay(&capabilities.features) {
                return Ok(None);
            }
            stream.send(encode(&put)?).await?;
            let Some(frame) = stream.next_frame().await? else {
                return Ok(None);
            };
            let WireMessage::Relay(RelayMessage::Ack {
                id, result, reason, ..
            }) = decode(&frame)?
            else {
                return Ok(None);
            };
            let expected_id = relay_item_id(kind, &payload);
            if id != expected_id {
                return Ok(None);
            }
            if result == RelayAckResult::Refused {
                ctx.finding(
                    "relay_refused",
                    format!(
                        "a relay refused to hold an item: {}",
                        reason
                            .map(|reason| format!("{reason:?}").to_lowercase())
                            .unwrap_or_else(|| "no reason".to_owned())
                    ),
                );
            } else {
                accepted += 1;
            }
            Ok::<_, PeerError>(Some(()))
        }
        .await;
        stream.close();
        result?;
        if accepted >= MAX_RELAYS {
            break;
        }
    }
    if accepted > 0 {
        if let RelayEvent::Request(request) = &binding.event {
            ctx.relay_held
                .lock()
                .unwrap()
                .insert(request.request_id.as_str().to_owned());
        }
    }
    Ok(accepted > 0)
}

fn candidates(
    options: &PeerRelayOptions,
    ctx: &Context,
    snapshot: &SocialSnapshot,
) -> Vec<PeerKey> {
    let mut peers = Vec::new();
    for peer in &options.relays {
        if peer != ctx.key() && !peers.contains(peer) {
            peers.push(peer.clone());
        }
    }
    for edge in snapshot.edges.iter().filter(|edge| {
        edge.deleted_at.is_none()
            && matches!(
                edge.status,
                crate::friend::FriendStatus::Accepted | crate::friend::FriendStatus::Allowed
            )
    }) {
        if let Some(peer) = &edge.peer_key {
            if peer != ctx.key() && !peers.contains(peer) {
                peers.push(peer.clone());
            }
        }
    }
    peers
}

pub(super) async fn refresh(
    ctx: &std::sync::Arc<Context>,
    known: &HashSet<PeerKey>,
) -> Result<(), PeerError> {
    let Some(options) = relay_options(ctx) else {
        return Ok(());
    };
    let snapshot = ctx.read(peer_scope(ctx, known.iter())).await?;
    let restricted = matches!(ctx.state.lock().await.reachability, Reachability::Nobody);
    let peers = if restricted {
        options.relays.clone()
    } else {
        candidates(options, ctx, &snapshot)
    };
    for peer in peers.into_iter().take(MAX_RELAYS) {
        let avatar = ctx.advertised_avatar(&peer).await?;
        let stream = match ctx.dial_identity(&peer).await {
            Ok(stream) => stream,
            Err(PeerError::Dial(_)) => continue,
            Err(error) => return Err(error),
        };
        let exchange = async {
            let hello = CoreMessage::Hello {
                v: 1,
                node_id: ctx
                    .key()
                    .canonical_text()
                    .map_err(|_| PeerError::Invalid("invalid local key"))?,
                username: None,
                avatar_blob_id: avatar,
                capabilities: local_capabilities(ctx).with_feature(RELAY_PULL_FEATURE, 1),
            };
            stream.send(encode_frame(&hello)?).await?;
            let Some(frame) = stream.next_frame().await? else {
                return Ok::<_, PeerError>(());
            };
            let WireMessage::Core(message) = decode(&frame)? else {
                return Ok(());
            };
            let CoreMessage::HelloOk {
                capabilities,
                avatar_blob_id,
                ..
            } = *message
            else {
                return Ok(());
            };
            ctx.observe_version(&peer, &capabilities);
            ctx.observe_avatar_reply(&peer, &capabilities, avatar_blob_id);
            if !agreed_relay(&capabilities.features) {
                return Ok(());
            }
            while let Some(frame) = stream.next_frame().await? {
                let WireMessage::Relay(RelayMessage::Items { items, .. }) = decode(&frame)? else {
                    break;
                };
                let ids = receive_items(ctx, &peer, &items).await?;
                if ids.is_empty() {
                    break;
                }
                stream
                    .send(encode(&RelayMessage::Taken { v: 1, ids })?)
                    .await?;
            }
            Ok(())
        }
        .await;
        stream.close();
        exchange?;
    }
    Ok(())
}

pub(super) fn watch_delay() -> i64 {
    WATCH_MS
}

pub(super) fn local_capabilities(ctx: &Context) -> Capabilities {
    let mut capabilities = Capabilities::new(BrowseCapability::Knock)
        .with_feature(avatar::FEATURE, avatar::VERSION)
        .with_feature(GROUPS_FEATURE, GROUPS_VERSION);
    capabilities.agent = ctx.options.agent.clone();
    if relay_configured(ctx) {
        capabilities.with_feature(RELAY_ITEMS_FEATURE, RELAY_ITEMS_VERSION)
    } else {
        capabilities
    }
}

pub(super) fn relay_configured(ctx: &Context) -> bool {
    ctx.options.relay.is_some()
}

pub(super) fn is_relay_feature(features: &BTreeMap<String, u32>) -> bool {
    agreed_relay(features)
}

pub(super) fn remote_authority(message: &CoreMessage) -> Option<&[DeviceOp]> {
    let authority = message.friend_authority();
    (!authority.is_empty()).then_some(authority)
}

pub(super) fn remote_signature(message: &CoreMessage) -> Option<FriendSignature> {
    message.friend_signature().cloned()
}
