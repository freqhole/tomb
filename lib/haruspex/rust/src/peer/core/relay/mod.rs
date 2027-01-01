use std::collections::{BTreeMap, HashMap, HashSet};

use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::{
    devices::DeviceOp,
    identity::{signing::base64url_decode, PeerKey},
    inbox::{AppRelay, AppWrite, InboxStore},
    protocol::codec::FriendSignature,
    protocol::{
        encode_with_registry, kinds::avatar, BrowseCapability, Capabilities, CoreMessage,
        RegisteredMessage, RelayAckReason, RelayApps, RelayMessage, RelayWireItem, GROUPS_FEATURE,
        GROUPS_VERSION, MAX_RELAY_BATCH, MAX_RELAY_PAYLOAD_BYTES, RELAY_ITEMS_FEATURE,
        RELAY_ITEMS_VERSION, RELAY_ITEM_KINDS,
    },
    relay::{RelayHoldFor, RelayItem, RelayPolicy, RelayRefusal, RelayTarget},
    social::{
        decision_ids_for, Caller, FriendOutcome, FriendOutcomeProfile, FriendRequestOutcomeEvent,
        IncomingFriendRequest, Introduction, OriginProofError, RelayDelivery, RelayEvent,
        RelayOriginBinding, RequestId, RequestSource, SocialError, SocialScope, UnixMillis,
        MAX_UNIX_MILLIS,
    },
};

use super::{
    frame::{decode_wire as decode, encode as encode_frame, WireMessage},
    Context, PeerError, PeerRelayOptions,
};

#[cfg(feature = "seal")]
mod admission;
#[cfg(all(test, feature = "seal"))]
mod admission_tests;
mod deliver;
mod hand_off;
mod hold;
#[cfg(test)]
mod selection_tests;
#[cfg(test)]
mod tickets_tests;

pub(super) use deliver::RELAY_DELIVER_FEATURE;
pub use hand_off::PreparedItem;
pub(super) use hand_off::{hand_off_item, RelayOutbox, RELAY_OUTBOX};
pub(super) use hold::{hold, serve};

pub(super) const MAX_RELAYS: usize = 3;
const TAKEN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
const WATCH_MS: i64 = 60_000;
pub(super) const RELAY_PULL_FEATURE: &str = "relay-pull";
pub(super) const RELAY_APP_INFO_FEATURE: &str = "relay-app-info";
/// the dedicated exchange that puts or pulls sealed admission copies at a relay hub.
pub(super) const RELAY_ADMISSION_FEATURE: &str = "relay-admission";
/// how long one sealing key generation stays live; a refresh past half of it rotates.
#[cfg(feature = "seal")]
const ADMISSION_KEY_LIFETIME_MS: u64 = crate::relay::admission::MAX_LIFETIME_MS;
const OUTBOX_POLICY: RelayPolicy = RelayPolicy {
    hold_for: RelayHoldFor::Friends,
    max_items: u64::MAX,
    max_per_peer: u64::MAX,
    max_per_target: u64::MAX,
    max_payload_bytes: u64::MAX,
    max_ttl_ms: u64::MAX,
    max_bytes: None,
    max_bytes_per_peer: None,
    max_bytes_per_target: None,
    slot_floor_ms: None,
};

#[derive(Deserialize)]
struct FriendPayload {
    statement: Value,
    signature: FriendSignature,
    #[serde(default)]
    authority: Option<Vec<DeviceOp>>,
    #[serde(default)]
    tickets: Option<Value>,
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
    /// the relayed copy's unsigned ticket bundles, for the carrier check.
    #[cfg_attr(not(test), allow(dead_code))]
    tickets: Option<Value>,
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

/// the statement as a hub holds it: the name and short message only, no picture or bio.
fn hub_copy(binding: &RelayOriginBinding) -> RelayOriginBinding {
    let mut binding = binding.clone();
    match &mut binding.event {
        RelayEvent::Request(request) => {
            let introduction = &mut request.introduction;
            introduction.bio = None;
            introduction.avatar = None;
            introduction.accent = None;
        }
        RelayEvent::Outcome(outcome) => {
            if let Some(profile) = &mut outcome.profile {
                profile.bio = None;
                profile.accent = None;
            }
        }
    }
    binding
}

fn friend_payload(
    binding: &RelayOriginBinding,
    signature: &FriendSignature,
    authority: Option<&[DeviceOp]>,
    tickets: &[Value],
) -> Result<Vec<u8>, PeerError> {
    let statement = serde_json::from_slice(&crate::social::statement_bytes(binding)?)?;
    let mut payload = Map::from_iter([
        ("statement".to_owned(), statement),
        ("signature".to_owned(), serde_json::to_value(signature)?),
    ]);
    if let Some(authority) = authority {
        payload.insert("authority".to_owned(), serde_json::to_value(authority)?);
    }
    let bytes = serde_json::to_vec(&Value::Object(payload.clone()))?;
    // the optional tickets ride outside the statement, trimmed (in their carried order of
    // suites) to what still fits the relay cap; the rest follows by the direct exchange.
    let room = MAX_RELAY_PAYLOAD_BYTES.saturating_sub(bytes.len() + r#","tickets":"#.len());
    let tickets = crate::social::inline_tickets(tickets, None, room);
    if tickets.is_empty() {
        return Ok(bytes);
    }
    payload.insert("tickets".to_owned(), Value::Array(tickets));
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
        tickets: payload.tickets,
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
        RelayRefusal::QuotaBytes => RelayAckReason::QuotaBytes,
        RelayRefusal::BadProof => RelayAckReason::BadProof,
        RelayRefusal::SlotConflict => RelayAckReason::SlotConflict,
        RelayRefusal::RateLimited => RelayAckReason::RateLimited,
    }
}

fn peer_scope<'a>(ctx: &Context, peers: impl IntoIterator<Item = &'a PeerKey>) -> SocialScope {
    ctx.scope(peers)
}

fn relay_options(ctx: &Context) -> Option<&PeerRelayOptions> {
    ctx.options.relay.as_ref()
}

/// `pushed`: a hub dialled this peer to deliver; only friend statements are read from it,
/// and it may hand them over like a used hub, on the author's origin signature.
pub(super) async fn receive_items(
    ctx: &std::sync::Arc<Context>,
    from: &PeerKey,
    items: &[RelayWireItem],
    pushed: bool,
) -> Result<Vec<String>, PeerError> {
    let mut taken = Vec::new();
    // a hub this peer has a role on may hand over first requests from non-friends.
    let mut used_hub: Option<bool> = pushed.then_some(true);
    #[cfg(feature = "seal")]
    let (mut waiting, mut recheck) = (Vec::new(), 0);
    for item in items {
        if pushed && !hold::friend_kind(&item.kind) {
            continue;
        }
        #[cfg(feature = "seal")]
        if item.kind == crate::seal::MLS_KIND {
            if super::sealed::receive(ctx, item).await {
                taken.push(item.id.clone());
                recheck = waiting.len();
            } else {
                waiting.push(item);
            }
            continue;
        }
        if item.kind == crate::relay::admission::KIND {
            // a copy this peer cannot open yet stays at the relay hub until it expires.
            #[cfg(feature = "seal")]
            if ctx.receive_held_admission(from, item).await {
                taken.push(item.id.clone());
            }
            continue;
        }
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
        if used_hub.is_none() {
            used_hub = Some(used_app_relay_keys(ctx).await?.contains(from));
        }
        let delivery =
            RelayDelivery::new(ctx.key().clone(), &evidence).from_used_hub(used_hub == Some(true));
        let scope = peer_scope(ctx, [from, &author]);
        let now = ctx.options.clock.now();
        let result = match &parsed.binding.event {
            RelayEvent::Outcome(outcome) if &outcome.from == from => ctx
                .social()
                .receive_direct(
                    &scope,
                    from,
                    delivery,
                    parsed.binding.event.clone(),
                    now,
                    &ids,
                )
                .await
                .map(|(result, _)| result),
            _ => {
                let core = ctx.clone();
                crate::social::SocialRelayEngine::new(ctx.options.store.as_ref(), None)
                    .with_executor(ctx.as_ref())
                    .deliver_filtered(
                        &Caller::new(super::PEER_CORE_APP),
                        &scope,
                        from,
                        &delivery,
                        &parsed.binding.event,
                        now,
                        &ids,
                        move |tx, requester| {
                            Box::pin(async move {
                                core.is_ignored_identity(tx, &requester, now)
                                    .await
                                    .map_err(super::retention::social_error)
                            })
                        },
                    )
                    .await
            }
        };
        match result {
            Err(SocialError::RequestSuppressed) => {
                ctx.request_suppressed();
                taken.push(item.id.clone());
            }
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
                if let RelayEvent::Outcome(outcome) = &parsed.binding.event {
                    if !result.decision.delta.operations.is_empty() {
                        ctx.outbox_delivered(
                            outcome.request_id.as_str(),
                            super::outbound::FRIEND_OUTBOX,
                            &author,
                        )
                        .await?;
                    }
                }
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
                if !pushed {
                    ctx.remember(&mut state, from.clone()).await?;
                }
                ctx.remember(&mut state, author).await?;
                if matches!(parsed.binding.event, RelayEvent::Request(_))
                    && !result.decision.delta.operations.is_empty()
                {
                    let known = state.known.iter().cloned().collect::<Vec<_>>();
                    ctx.cap_pending(&known).await?;
                }
                ctx.capture_local_change(&state).await;
                ctx.reconcile(&mut state).await?;
                drop(state);
                // a held batch can be long; each applied statement shows at once.
                ctx.changed();
                taken.push(item.id.clone());
            }
        }
    }
    // a later welcome or commit in this batch may have opened an earlier orphan.
    #[cfg(feature = "seal")]
    for item in waiting.into_iter().take(recheck) {
        if super::sealed::receive(ctx, item).await {
            taken.push(item.id.clone());
        }
    }
    Ok(taken)
}

fn agreed_relay(features: &BTreeMap<String, u32>) -> bool {
    features
        .get(RELAY_ITEMS_FEATURE)
        .is_some_and(|version| *version >= 1)
}

/// the pulling key proves itself as `peer`, or has active device evidence binding it to `peer`:
/// held history, or the signed history the device carried on this session.
async fn proves_target(
    ctx: &Context,
    peer: &PeerKey,
    device: &PeerKey,
    carried: Option<&[DeviceOp]>,
) -> Result<bool, PeerError> {
    use super::devices::{AppDeviceIdentity, Sender};
    Ok(match ctx.resolve_device(device).await? {
        Sender::Friend(identity) => &identity == peer,
        Sender::Unknown if hosts_apps(ctx) => match carried {
            Some(ops) => carried_proves(ctx, peer, device, ops).await?,
            None => match ctx.app_device_identity(device, None).await? {
                AppDeviceIdentity::Active(identity) => &identity == peer,
                AppDeviceIdentity::Unproven => device == peer,
                AppDeviceIdentity::Refused => false,
            },
        },
        _ => false,
    })
}

/// a device that is not the identity key proves it is a live device of `identity` with signed
/// history it carried itself, checked against held revocations. nothing is kept.
pub(super) async fn carried_proves(
    ctx: &Context,
    identity: &PeerKey,
    device: &PeerKey,
    ops: &[DeviceOp],
) -> Result<bool, PeerError> {
    if identity == device || ops.is_empty() || !hosts_apps(ctx) {
        return Ok(false);
    }
    Ok(ctx
        .verified_app_request(identity, device, false, Some(ops))
        .await
        .is_ok_and(|proved| proved.is_some()))
}

fn hosts_apps(ctx: &Context) -> bool {
    relay_options(ctx)
        .and_then(|options| options.hosted_apps.as_ref())
        .is_some_and(|apps| !apps.is_empty())
}

/// serves held items to a puller. `admission`: the dedicated admission pull, which serves only
/// the sealed admission copies addressed to the key the puller dialled from, and nothing else.
/// `carried`: signed device history the puller sent on this session to claim `peer`.
pub(super) async fn serve_target(
    ctx: &Context,
    peer: &PeerKey,
    device: &PeerKey,
    stream: &dyn super::super::Stream,
    admission: bool,
    carried: Option<&[DeviceOp]>,
) -> Result<(), PeerError> {
    let Some(options) = relay_options(ctx) else {
        return Ok(());
    };
    options.store.expire(ctx.options.clock.now()).await?;
    // items for the person, then sealed items for the device that pulls.
    let mut targets = vec![RelayTarget::Peer(peer.clone())];
    if admission {
        targets = vec![RelayTarget::Peer(device.clone())];
    } else if device != peer {
        targets.push(RelayTarget::Peer(device.clone()));
    }
    let mut held = deliverable(ctx, options, &targets, device, admission).await?;
    if held.is_empty() {
        stream.close();
        return Ok(());
    }
    while !held.is_empty() {
        if !admission && !proves_target(ctx, peer, device, carried).await? {
            stream.close();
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
                    suite: (item.suite != "none").then(|| item.suite.clone()),
                    slot: item.slot.clone(),
                    remaining_ttl_ms: None,
                })
                .collect(),
        };
        stream.send(encode(&message)?).await?;
        let Ok(frame) = tokio::time::timeout(TAKEN_TIMEOUT, stream.next_frame()).await else {
            stream.close();
            return Ok(());
        };
        let Some(frame) = frame? else {
            return Ok(());
        };
        let WireMessage::Relay(RelayMessage::Taken { ids, .. }) = decode(&frame)? else {
            break;
        };
        let taken: Vec<_> = held.iter().filter(|item| ids.contains(&item.id)).collect();
        if taken.is_empty() {
            break;
        }
        for target in &targets {
            let ids: Vec<_> = taken
                .iter()
                .filter(|item| &item.target == target)
                .map(|item| item.id.clone())
                .collect();
            if !ids.is_empty() {
                options.store.remove(target, &ids).await?;
            }
        }
        // a partial take (a sealed item the seal still holds) ends this pull; the stream is
        // closed so the puller does not wait for a batch that is not coming.
        if taken.len() < held.len() {
            break;
        }
        held = deliverable(ctx, options, &targets, device, admission).await?;
    }
    stream.close();
    Ok(())
}

async fn relay_info(ctx: &Context, relay: &PeerKey) -> Option<RelayApps> {
    let stream = ctx.dial_identity(relay).await.ok()?;
    let result = async {
        let hello = CoreMessage::Hello {
            v: 1,
            node_id: ctx.key().canonical_text().ok()?,
            username: None,
            avatar_blob_id: None,
            capabilities: exchange_capabilities(ctx)
                .with_feature(RELAY_ITEMS_FEATURE, RELAY_ITEMS_VERSION)
                .with_feature(RELAY_APP_INFO_FEATURE, 1),
        };
        stream.send(encode_frame(&hello).ok()?).await.ok()?;
        let frame = stream.next_frame().await.ok()??;
        let WireMessage::Core(reply) = decode(&frame).ok()? else {
            return None;
        };
        let CoreMessage::HelloOk { capabilities, .. } = *reply else {
            return None;
        };
        ctx.observe_version(relay, &capabilities);
        if capabilities
            .features
            .get(RELAY_ITEMS_FEATURE)
            .is_none_or(|version| *version < RELAY_ITEMS_VERSION)
        {
            return None;
        }
        stream
            .send(encode(&RelayMessage::Info { v: 2 }).ok()?)
            .await
            .ok()?;
        let frame = stream.next_frame().await.ok()??;
        match decode(&frame).ok()? {
            WireMessage::Relay(RelayMessage::Limits { v: 2, apps, .. }) => Some(apps),
            _ => None,
        }
    }
    .await;
    stream.close();
    result
}

async fn refresh_app_providers(
    ctx: &Context,
    relay: &PeerKey,
    app_ids: &[String],
    allow_bind: bool,
) -> Result<(), PeerError> {
    let Some(RelayApps::Only(hosted)) = relay_info(ctx, relay).await else {
        return Ok(());
    };
    let inbox = ctx.inbox();
    for app in app_ids {
        let entry = inbox
            .get_app(app)
            .await
            .map_err(|_| PeerError::Invalid("app registry unavailable"))?;
        let Some(entry) = entry else {
            continue;
        };
        let expected_key = entry.relay.as_ref().map(|current| current.key.clone());
        let current_key_matches = expected_key.as_ref() == Some(relay);
        let provides = hosted.iter().any(|hosted_app| hosted_app == app);
        if !current_key_matches && !(allow_bind && provides) {
            continue;
        }
        let changed = inbox
            .write_app(AppWrite::RefreshRelay {
                id: app.clone(),
                expected_key,
                relay: AppRelay {
                    key: relay.clone(),
                    provides,
                    checked_at: Some(ctx.options.clock.now()),
                },
            })
            .await
            .map_err(|_| PeerError::Invalid("app registry unavailable"))?;
        if changed {
            ctx.changed();
        }
    }
    Ok(())
}

pub(super) async fn refresh_app_provider(
    ctx: &Context,
    app: &str,
    relay: &PeerKey,
) -> Result<(), PeerError> {
    refresh_app_providers(ctx, relay, &[app.to_owned()], true).await
}

pub(super) async fn refresh_registered_app_providers(ctx: &Context) -> Result<(), PeerError> {
    let mut by_relay: HashMap<PeerKey, Vec<String>> = HashMap::new();
    for (app, relay) in used_app_relays(ctx).await? {
        by_relay.entry(relay).or_default().push(app);
    }
    for (relay, app_ids) in by_relay {
        refresh_app_providers(ctx, &relay, &app_ids, false).await?;
    }
    Ok(())
}

pub(super) async fn refresh_apps_for_relay(
    ctx: &Context,
    relay: &PeerKey,
) -> Result<(), PeerError> {
    let app_ids: Vec<_> = ctx
        .inbox()
        .list_apps()
        .await
        .map_err(|_| PeerError::Invalid("app registry unavailable"))?
        .into_iter()
        .filter(|app| app.relay.as_ref().is_some_and(|entry| &entry.key == relay))
        .map(|app| app.app)
        .collect();
    if !app_ids.is_empty() {
        refresh_app_providers(ctx, relay, &app_ids, false).await?;
    }
    Ok(())
}

/// `admission` picks the sealed admission copies alone, else everything but them: those copies
/// leave the relay hub only through the dedicated admission pull.
/// what `store` holds for `targets`, as given to `device`: a device-form item (a sealed copy)
/// goes only to the key it names, so another device of the person gets the person's
/// identity-form items and its own copies, never a sibling's.
async fn held_for(
    options: &PeerRelayOptions,
    targets: &[RelayTarget],
    device: &PeerKey,
    admission: bool,
) -> Result<Vec<RelayItem>, PeerError> {
    let mut held = Vec::new();
    for target in targets {
        let room = MAX_RELAY_BATCH - held.len();
        if room > 0 {
            held.extend(
                options
                    .store
                    .for_target(target, usize::MAX)
                    .await?
                    .into_iter()
                    .filter(|item| (item.kind == crate::relay::admission::KIND) == admission)
                    .filter(|item| given_to(item, device))
                    .take(room),
            );
        }
    }
    Ok(held)
}

fn given_to(item: &RelayItem, device: &PeerKey) -> bool {
    match &item.target {
        RelayTarget::Peer(key) if key != device => crate::relay::relay_kind(&item.kind)
            .is_none_or(|row| row.target != crate::relay::RelayTargetForm::Device),
        _ => true,
    }
}

async fn deliverable(
    ctx: &Context,
    options: &PeerRelayOptions,
    targets: &[RelayTarget],
    device: &PeerKey,
    admission: bool,
) -> Result<Vec<RelayItem>, PeerError> {
    let mut held = held_for(options, targets, device, admission).await?;
    if !options
        .hosted_apps
        .as_ref()
        .is_some_and(|apps| !apps.is_empty())
    {
        held.retain(|item| item.kind == "haruspex:friend-outcome" && &item.from == ctx.key());
    }
    Ok(held)
}

pub(super) fn push_on_arrival(ctx: &Context, peer: &PeerKey, device: &PeerKey) {
    let weak = ctx.weak.clone();
    let peer = peer.clone();
    let device = device.clone();
    ctx.tasks.lock().unwrap().spawn_on(
        async move {
            let Some(ctx) = weak.upgrade() else { return };
            hand_off::retry(&ctx);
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
    let targets = [
        RelayTarget::Peer(peer.clone()),
        RelayTarget::Peer(device.clone()),
    ];
    if deliverable(ctx, options, &targets, device, false)
        .await?
        .is_empty()
        || !matches!(ctx.resolve_device(device).await?, super::devices::Sender::Friend(ref identity) if identity == peer)
    {
        return Ok(());
    }
    let stream = ctx.dial_friend(device, peer).await?;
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
        capabilities: ctx
            .profile_capabilities(
                Capabilities::new(BrowseCapability::Knock)
                    .with_feature(RELAY_ITEMS_FEATURE, RELAY_ITEMS_VERSION),
                Some(peer),
            )
            .await?,
    };
    stream.0.send(encode_frame(&hello)?).await?;
    if let Some(frame) = stream.0.next_frame().await? {
        if let WireMessage::Core(message) = decode(&frame)? {
            if let CoreMessage::HelloOk { capabilities, .. } = *message {
                ctx.observe_version(peer, &capabilities);
                ctx.observe_profile_revision(peer, device, &capabilities);
                if agreed_relay(&capabilities.features) {
                    serve_target(ctx, peer, device, stream.0.as_ref(), false, None).await?;
                }
            }
        }
    }
    Ok(())
}

pub(super) async fn hand_off(
    ctx: &Context,
    target: &PeerKey,
    binding: &RelayOriginBinding,
    authority: Option<&[DeviceOp]>,
) -> Result<bool, PeerError> {
    let Some(options) = relay_options(ctx) else {
        return Ok(false);
    };
    // the hub copy is unsealed, so it carries the name and short message only: the
    // sending device signs that trimmed statement again for it.
    let binding = &hub_copy(binding);
    let signer = ctx.options.signer.as_ref();
    let signature = &FriendSignature::new(
        signer.sign(&crate::social::statement_bytes(binding)?)?,
        (signer.key() != ctx.key()).then(|| signer.key().clone()),
    );
    // assumption: the outbound message's tickets reach the relay copy.
    let payload = friend_payload(binding, signature, authority, &[])?;
    if payload.len() > MAX_RELAY_PAYLOAD_BYTES {
        ctx.finding(
            "relay_payload_too_large",
            "the signed friend statement exceeds the relay payload limit",
        );
        return Ok(false);
    }
    let kind = friend_kind(binding);
    let now = ctx.options.clock.now();
    let deadline = request_deadline(&binding.event);
    if matches!(&binding.event, RelayEvent::Outcome(_)) {
        let expires_at = deadline
            .unwrap_or_else(|| UnixMillis::new(MAX_UNIX_MILLIS).expect("valid maximum timestamp"));
        let item = RelayItem::new(
            kind,
            RelayTarget::Peer(target.clone()),
            ctx.key().clone(),
            payload.clone(),
            expires_at,
            ctx.key().clone(),
            now,
        );
        options.store.put(&item, &OUTBOX_POLICY).await?;
    }
    let item = PreparedItem {
        kind: kind.to_owned(),
        suite: "none".to_owned(),
        target: RelayTarget::Peer(target.clone()),
        slot: None,
        ttl_ms: deadline.map_or(0, |at| u64::try_from(at.get() - now.get()).unwrap_or(0)),
        app: None,
        payload,
        proof: None,
    };
    Ok(!hand_off_item(ctx, &item).await?.is_empty())
}

/// used, currently providing app relays in registration order.
async fn used_app_relays(ctx: &Context) -> Result<Vec<(String, PeerKey)>, PeerError> {
    let Some(_options) = relay_options(ctx) else {
        return Ok(Vec::new());
    };
    app_relays_in_use(ctx).await
}

/// the app relays this peer has not turned off, whether or not it holds anything itself.
pub(super) async fn app_relays_in_use(ctx: &Context) -> Result<Vec<(String, PeerKey)>, PeerError> {
    let stored = super::settings::load(ctx.options.store.as_ref()).await?;
    let apps = ctx
        .inbox()
        .list_apps()
        .await
        .map_err(|_| PeerError::Invalid("could not load app relay choices"))?;
    let mut relays = Vec::new();
    for app in apps {
        let use_relay = stored
            .relay_use
            .get(&app.app)
            .copied()
            .unwrap_or(super::settings::RelayUse::Use);
        if use_relay == super::settings::RelayUse::Use {
            if let Some(relay) = app.relay {
                if relay.provides {
                    relays.push((app.app, relay.key));
                }
            }
        }
    }
    Ok(relays)
}

pub(super) async fn used_app_relay_keys(ctx: &Context) -> Result<Vec<PeerKey>, PeerError> {
    let mut seen = HashSet::new();
    Ok(used_app_relays(ctx)
        .await?
        .into_iter()
        .filter_map(|(_, key)| seen.insert(key.clone()).then_some(key))
        .collect())
}

/// the hubs to hand an item for `target` to. a friend statement (`own_hubs`) goes to every own
/// hub, since its target is not a friend yet and shares no known app; anything else goes
/// only to hubs of apps the target person is known to use.
async fn candidates(
    ctx: &Context,
    target: &RelayTarget,
    bound_app: Option<&str>,
    own_hubs: bool,
) -> Result<Vec<(String, PeerKey)>, PeerError> {
    use super::devices::Sender;
    let person = match target {
        RelayTarget::Peer(peer) if peer != ctx.key() => match ctx.resolve_device(peer).await? {
            Sender::Sibling => None,
            Sender::Friend(identity) => Some(identity),
            Sender::Removed | Sender::Suspended(_) => return Ok(Vec::new()),
            Sender::Unknown => Some(peer.clone()),
        },
        _ => None,
    };
    let person = person.filter(|_| !own_hubs);
    let mut shared = HashSet::new();
    if let Some(person) = &person {
        let id = crate::social::RecordId::new(
            person
                .canonical_text()
                .map_err(|_| PeerError::Invalid("invalid profile key"))?,
        )
        .map_err(PeerError::Invalid)?;
        let mut tx = ctx.options.store.begin().await?;
        let row = tx
            .load_opaque(
                "peer_core_friend_ext",
                &id,
                crate::record::RecordLimits::DEFAULT,
            )
            .await;
        tx.rollback().await;
        if let Some(row) = row?.filter(|row| row.deleted_at.is_none()) {
            let namespaces: BTreeMap<String, Value> = serde_json::from_value(row.value)?;
            shared.extend(namespaces.into_iter().filter_map(|(app, value)| {
                value
                    .get("v")
                    .and_then(Value::as_u64)
                    .filter(|v| *v > 0)
                    .map(|_| app)
            }));
        }
    }
    let mut seen = HashSet::new();
    let mut selected = Vec::new();
    for (app, key) in used_app_relays(ctx).await? {
        if bound_app.is_some_and(|bound| bound != app) {
            continue;
        }
        if &key == ctx.key() || matches!(target, RelayTarget::Peer(peer) if peer == &key) {
            continue;
        }
        if let Some(person) = &person {
            if !shared.contains(&app) && !admin_knows_member(ctx, &app, person).await? {
                continue;
            }
        }
        if seen.insert(key.clone()) {
            selected.push((app, key));
        }
        if selected.len() == MAX_RELAYS {
            break;
        }
    }
    Ok(selected)
}

async fn admin_knows_member(ctx: &Context, app: &str, person: &PeerKey) -> Result<bool, PeerError> {
    use crate::peer::admin::{AdminResource, AdminResourceKind};
    let Some(authority) = &ctx.options.admin_authority else {
        return Ok(false);
    };
    let resource = AdminResource {
        kind: AdminResourceKind::App,
        id: app.to_owned(),
    };
    let result = async {
        let Some(session) = authority.acquire(&resource, ctx.key()).await? else {
            return Ok(false);
        };
        if session.identity() != ctx.key()
            || session.resource_kind() != AdminResourceKind::App
            || !session
                .role_of(ctx.key())
                .await?
                .is_some_and(|role| role.is_admin())
        {
            return Ok(false);
        }
        Ok::<_, crate::peer::admin::AdminError>(
            session
                .role_of(person)
                .await?
                .is_some_and(|role| role != crate::acl::Role::Blocked),
        )
    }
    .await;
    result.map_err(|error| {
        ctx.finding("relay_membership_failed", error);
        PeerError::Invalid("could not read relay app membership")
    })
}

pub(super) async fn refresh(
    ctx: &std::sync::Arc<Context>,
    known: &HashSet<PeerKey>,
) -> Result<(), PeerError> {
    // an authority keeps its sealing keys and pulls held requests whether or not it holds
    // anything for others; an applicant hands off again the requests its relay hub missed.
    #[cfg(feature = "seal")]
    admission::refresh(ctx).await?;
    #[cfg(feature = "seal")]
    ctx.retry_hand_offs().await?;
    let Some(_options) = relay_options(ctx) else {
        return refresh_registered_app_providers(ctx).await;
    };
    hand_off::retry(ctx);
    deliver::retry(ctx);
    pull_hubs(
        ctx,
        used_app_relay_keys(ctx).await?.into_iter().take(MAX_RELAYS),
        false,
    )
    .await?;
    // a friend on another relay hub for the same app holds there for this peer.
    let snapshot = ctx.read(ctx.scope(known.iter())).await?;
    pull_hubs(ctx, ctx.friend_relay_hubs(&snapshot).await?, false).await?;
    refresh_registered_app_providers(ctx).await
}

async fn pull_hubs(
    ctx: &std::sync::Arc<Context>,
    peers: impl IntoIterator<Item = PeerKey>,
    admission: bool,
) -> Result<(), PeerError> {
    let mut tasks = tokio::task::JoinSet::new();
    for peer in peers {
        let ctx = ctx.clone();
        tasks.spawn(async move { pull(&ctx, &peer, admission).await });
    }
    let mut result = Ok(());
    while let Some(joined) = tasks.join_next().await {
        let pulled = joined
            .map_err(std::io::Error::other)
            .map_err(PeerError::from)?;
        result = result.and(pulled);
    }
    result
}

/// dials one relay hub and takes what it holds for this peer. `admission`: the dedicated
/// admission pull, which brings only the sealed admission copies addressed to this key.
async fn pull(
    ctx: &std::sync::Arc<Context>,
    peer: &PeerKey,
    admission: bool,
) -> Result<(), PeerError> {
    let avatar = if admission {
        None
    } else {
        ctx.advertised_avatar(peer).await?
    };
    let (device, stream) = match ctx.dial_identity_device(peer).await {
        Ok(stream) => stream,
        Err(PeerError::Dial(_)) => return Ok(()),
        Err(error) => return Err(error),
    };
    let exchange = async {
        // a linked device carries its signed history to a hub that holds none of it, so the
        // hub can serve what it holds for the person. nothing is registered there.
        if !admission
            && ctx.options.signer.key() != ctx.key()
            && !matches!(
                ctx.resolve_device(&device).await?,
                super::devices::Sender::Friend(_)
            )
        {
            if let Some(ops) = ctx.app_request_proof().await? {
                ctx.send_device_history(stream.as_ref(), ops).await?;
            }
        }
        let capabilities = exchange_capabilities(ctx).with_feature(RELAY_PULL_FEATURE, 1);
        let capabilities = if admission {
            capabilities
                .with_feature(RELAY_ITEMS_FEATURE, RELAY_ITEMS_VERSION)
                .with_feature(RELAY_ADMISSION_FEATURE, 1)
        } else {
            ctx.profile_capabilities(capabilities, Some(peer)).await?
        };
        let hello = CoreMessage::Hello {
            v: 1,
            node_id: ctx
                .key()
                .canonical_text()
                .map_err(|_| PeerError::Invalid("invalid local key"))?,
            username: None,
            avatar_blob_id: avatar,
            capabilities,
        };
        stream.send(encode_frame(&hello)?).await?;
        let Some(frame) = stream.next_frame().await? else {
            return Ok::<_, PeerError>(());
        };
        let Ok(WireMessage::Core(message)) = decode(&frame) else {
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
        ctx.observe_version(peer, &capabilities);
        if !admission {
            ctx.observe_avatar_reply(peer, &device, &capabilities, avatar_blob_id);
        }
        if !agreed_relay(&capabilities.features) {
            return Ok(());
        }
        while let Some(frame) = stream.next_frame().await? {
            let items = match decode(&frame) {
                Ok(WireMessage::Relay(RelayMessage::Items { items, .. })) => items,
                Ok(_) => break,
                Err(_) => continue,
            };
            let ids = receive_items(ctx, peer, &items, false).await?;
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
    exchange
}

pub(super) fn watch_delay() -> i64 {
    WATCH_MS
}

fn exchange_capabilities(ctx: &Context) -> Capabilities {
    let mut capabilities = local_capabilities(ctx);
    // a relay-only session does not trade seal tickets or start a sealed conversation.
    capabilities
        .features
        .remove(crate::protocol::SEAL_TICKETS_FEATURE);
    capabilities
}

pub(super) fn local_capabilities(ctx: &Context) -> Capabilities {
    let mut capabilities = Capabilities::new(BrowseCapability::Knock)
        .with_feature(avatar::FEATURE, avatar::VERSION)
        .with_feature(GROUPS_FEATURE, GROUPS_VERSION)
        .with_feature(
            crate::protocol::INBOX_FEATURE,
            crate::protocol::INBOX_VERSION,
        );
    capabilities.agent = ctx.options.agent.clone();
    #[cfg(feature = "seal")]
    if ctx.options.chat.is_some() {
        capabilities = capabilities.with_feature(
            crate::protocol::SEAL_TICKETS_FEATURE,
            crate::protocol::SEAL_TICKETS_VERSION,
        );
    }
    if relay_configured(ctx) {
        capabilities.with_feature(RELAY_ITEMS_FEATURE, RELAY_ITEMS_VERSION)
    } else {
        capabilities
    }
}

/// one request and its answer with `relay`, after a hello that agrees on relay items v2; `None`
/// when it is unreachable, does not agree or does not answer.
pub(super) async fn exchange(
    ctx: &Context,
    relay: &PeerKey,
    message: &RelayMessage,
) -> Option<RelayMessage> {
    let stream = ctx.dial_identity(relay).await.ok()?;
    let mut capabilities = local_capabilities(ctx);
    if matches!(message, RelayMessage::Put { kind, .. } if kind == crate::relay::admission::KIND) {
        // an applicant need not hold for anyone to hand its sealed request to a relay hub.
        capabilities = capabilities
            .with_feature(RELAY_ITEMS_FEATURE, RELAY_ITEMS_VERSION)
            .with_feature(RELAY_ADMISSION_FEATURE, 1);
    } else if matches!(
        message,
        RelayMessage::Get {
            by: crate::protocol::RelayGetBy::Locator { .. },
            ..
        }
    ) {
        capabilities = capabilities
            .with_feature(RELAY_ITEMS_FEATURE, RELAY_ITEMS_VERSION)
            .with_feature(RELAY_APP_INFO_FEATURE, 1);
    }
    let result = async {
        let hello = CoreMessage::Hello {
            v: 1,
            node_id: ctx.key().canonical_text().ok()?,
            username: None,
            avatar_blob_id: None,
            capabilities,
        };
        stream.send(encode_frame(&hello).ok()?).await.ok()?;
        let frame = stream.next_frame().await.ok()??;
        let WireMessage::Core(reply) = decode(&frame).ok()? else {
            return None;
        };
        let CoreMessage::HelloOk { capabilities, .. } = *reply else {
            return None;
        };
        ctx.observe_version(relay, &capabilities);
        if capabilities
            .features
            .get(RELAY_ITEMS_FEATURE)
            .is_none_or(|version| *version < 2)
        {
            return None;
        }
        stream.send(encode(message).ok()?).await.ok()?;
        let frame = stream.next_frame().await.ok()??;
        match decode(&frame).ok()? {
            WireMessage::Relay(reply) => Some(reply),
            _ => None,
        }
    }
    .await;
    stream.close();
    result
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
