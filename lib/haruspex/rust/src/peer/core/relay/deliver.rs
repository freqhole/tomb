//! a relay hub helps deliver while people are offline: it dials the target of a held
//! first friend request or answer whose author has a live role here and whose handing device is
//! still one of the author's active devices, on the peer's retry schedule, until the hold
//! expires or the target takes it.

use std::{
    collections::{BTreeMap, HashMap},
    sync::Arc,
};

use crate::{
    identity::PeerKey,
    protocol::{
        BrowseCapability, Capabilities, CoreMessage, RelayMessage, RelayWireItem, MAX_RELAY_BATCH,
        RELAY_ITEMS_FEATURE, RELAY_ITEMS_VERSION,
    },
    relay::{RelayItem, RelayTarget},
};

use super::super::{
    frame::{decode_wire as decode, encode as encode_frame, WireMessage},
    ClosingStream, Context, PeerError,
};
use super::{
    agreed_relay, encode, encode_base64url, hold::best_role, hosts_apps, proves_target,
    relay_options, TAKEN_TIMEOUT, WATCH_MS,
};

/// the hello feature a hub carries when it dials to deliver held friend statements.
pub(in crate::peer::core) const RELAY_DELIVER_FEATURE: &str = "relay-deliver";
/// delivery dials one pass runs at a time: background work, never a burst.
const DIALS: usize = 2;
const KINDS: [&str; 2] = ["haruspex:friend-request", "haruspex:friend-outcome"];
/// the held friend statements one pass looks at, oldest first.
const SCAN: usize = 4096;

/// starts a background pass unless one is running. a pass covers the schedule slots since the
/// previous pass began, so a skipped tick is caught up by the next one.
pub(super) fn retry(ctx: &Arc<Context>) {
    if !hosts_apps(ctx) {
        return;
    }
    let now = ctx.options.clock.now().get();
    let since = {
        let mut state = ctx.hub_retry.lock().unwrap();
        if state.0 {
            return;
        }
        let since = state.1.unwrap_or(now - WATCH_MS);
        *state = (true, Some(now));
        since
    };
    let weak = ctx.weak.clone();
    ctx.tasks.lock().unwrap().spawn_on(
        async move {
            let Some(ctx) = weak.upgrade() else { return };
            if let Err(error) = pass(&ctx, since, now).await {
                ctx.finding("relay_delivery_failed", error);
            }
            ctx.hub_retry.lock().unwrap().0 = false;
        },
        &ctx.runtime,
    );
}

async fn pass(ctx: &Arc<Context>, since: i64, now: i64) -> Result<(), PeerError> {
    let Some(options) = relay_options(ctx) else {
        return Ok(());
    };
    let at = ctx.options.clock.now();
    options.store.expire(at).await?;
    let schedule = ctx.retry_schedule(None);
    let mut roles: HashMap<PeerKey, bool> = HashMap::new();
    let mut checked: HashMap<(PeerKey, PeerKey), bool> = HashMap::new();
    let mut targets: BTreeMap<String, (PeerKey, bool, Vec<RelayItem>)> = BTreeMap::new();
    for item in options.store.of_kinds(&KINDS, SCAN).await? {
        let RelayTarget::Peer(target) = &item.target else {
            continue;
        };
        if target == ctx.key() {
            continue;
        }
        // the author needs a live role here, and the handing device must still be one of
        // the author's active devices by the same device history check a pull makes: a
        // device removed since the hand-over, or one this hub cannot place, gets no push.
        let pair = (item.from.clone(), item.handed_by.clone());
        let allowed = match checked.get(&pair) {
            Some(allowed) => *allowed,
            None => {
                let role = match roles.get(&item.from) {
                    Some(role) => *role,
                    None => {
                        let role = best_role(ctx, options, &item.from, at).await?.is_some();
                        roles.insert(item.from.clone(), role);
                        role
                    }
                };
                // the hub's own siblings hand over as its identity, which needs no device check.
                let allowed = role
                    && (item.from == *ctx.key() && item.handed_by == item.from
                        || proves_target(ctx, &item.from, &item.handed_by, None).await?);
                checked.insert(pair, allowed);
                allowed
            }
        };
        if !allowed {
            continue;
        }
        // slot 0 is the hand-over itself; a slot in (since, now] makes the target due.
        let received = item.received_at.get();
        let due = schedule.attempts(now - received + 1)
            > schedule.attempts((since - received).max(0) + 1);
        let entry = targets
            .entry(item.target.to_string())
            .or_insert_with(|| (target.clone(), false, Vec::new()));
        entry.1 |= due;
        entry.2.push(item);
    }
    let mut due = targets
        .into_values()
        .filter(|(_, due, _)| *due)
        .map(|(target, _, items)| (target, items));
    let mut dials = tokio::task::JoinSet::new();
    loop {
        while dials.len() < DIALS {
            let Some((target, items)) = due.next() else {
                break;
            };
            let ctx = ctx.clone();
            dials.spawn(async move { ctx.with_deadline(deliver(&ctx, &target, items)).await });
        }
        let Some(joined) = dials.join_next().await else {
            break;
        };
        if let Ok(Err(error)) = joined {
            ctx.finding("relay_delivery_failed", error);
        }
    }
    Ok(())
}

/// one delivery exchange with the hub as dialler: hello, one items batch, `taken`.
async fn deliver(
    ctx: &Context,
    target: &PeerKey,
    mut items: Vec<RelayItem>,
) -> Result<(), PeerError> {
    let Some(options) = relay_options(ctx) else {
        return Ok(());
    };
    items.truncate(MAX_RELAY_BATCH);
    let stream = match ctx.dial_identity(target).await {
        Ok(stream) => ClosingStream(stream),
        Err(PeerError::Dial(_)) => return Ok(()),
        Err(error) => return Err(error),
    };
    let hello = CoreMessage::Hello {
        v: 1,
        node_id: ctx
            .key()
            .canonical_text()
            .map_err(|_| PeerError::Invalid("invalid local key"))?,
        username: None,
        avatar_blob_id: None,
        capabilities: Capabilities::new(BrowseCapability::Knock)
            .with_feature(RELAY_ITEMS_FEATURE, RELAY_ITEMS_VERSION)
            .with_feature(RELAY_DELIVER_FEATURE, 1),
    };
    stream.send(encode_frame(&hello)?).await?;
    let Some(frame) = stream.next_frame().await? else {
        return Ok(());
    };
    let Ok(WireMessage::Core(reply)) = decode(&frame) else {
        return Ok(());
    };
    let CoreMessage::HelloOk { capabilities, .. } = *reply else {
        return Ok(());
    };
    if capabilities.features.get(RELAY_DELIVER_FEATURE) != Some(&1)
        || !agreed_relay(&capabilities.features)
    {
        return Ok(());
    }
    let message = RelayMessage::Items {
        v: 1,
        items: items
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
        return Ok(());
    };
    let Some(frame) = frame? else {
        return Ok(());
    };
    let Ok(WireMessage::Relay(RelayMessage::Taken { ids, .. })) = decode(&frame) else {
        return Ok(());
    };
    let taken: Vec<_> = items
        .iter()
        .filter(|item| ids.contains(&item.id))
        .map(|item| item.id.clone())
        .collect();
    if !taken.is_empty() {
        options
            .store
            .remove(&RelayTarget::Peer(target.clone()), &taken)
            .await?;
    }
    Ok(())
}
