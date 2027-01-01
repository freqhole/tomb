//! handing a prepared item to up to three relays, and the relay outbox that keeps one until a
//! relay acks it or its ttl ends. the friend path is one caller; sealed kinds enqueue.

use std::sync::Arc;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{
    identity::signing::base64url_decode,
    protocol::{
        CoreMessage, RelayAckReason, RelayAckResult, RelayMessage, RelayProof, RELAY_ITEMS_FEATURE,
    },
    record::RecordLimits,
    relay::{relay_item_id, RelayTarget},
    social::{OpaqueSocialRecord, Reachability, RecordId, SocialTransaction, UnixMillis},
};

use super::super::{
    frame::{decode_wire as decode, encode as encode_frame, WireMessage},
    outbox::{OutboxDelivery, OutboxDraft, OutboxHandler, OutboxItem},
    timers::Timer,
    Context, PeerCore, PeerError, PeerKey,
};
use super::{candidates, encode, encode_base64url, peer_scope, relay_options, MAX_RELAYS};

pub(in crate::peer::core) const RELAY_OUTBOX: &str = "relay-item";
const PREPARED: &str = "relay_prepared";
/// a prepared payload is up to 1 MiB, so its record is larger than the default.
const PREPARED_LIMITS: RecordLimits = RecordLimits::new(2 * 1024 * 1024, 8);

/// contract 2.6: an item ready to hand over, the payload already sealed for its target.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedItem {
    pub kind: String,
    pub suite: String,
    pub target: RelayTarget,
    pub slot: Option<String>,
    /// a kind whose row has no default ttl (the friend kinds) sends none: its deadline is signed.
    pub ttl_ms: u64,
    pub app: Option<String>,
    pub payload: Vec<u8>,
    pub proof: Option<RelayProof>,
}

impl PreparedItem {
    pub fn id(&self) -> String {
        relay_item_id(&self.kind, &self.payload)
    }

    /// the put for a relay that agreed on `version`, or none when version 1 cannot carry it.
    fn put(&self, version: u32) -> Option<RelayMessage> {
        let signed = crate::relay::relay_kind(&self.kind)
            .is_some_and(|row| row.caps.default_ttl_ms.is_none());
        if version < 2
            && (self.suite != "none"
                || !signed
                || self.slot.is_some()
                || self.app.is_some()
                || self.proof.is_some())
        {
            return None;
        }
        let v2 = version >= 2;
        Some(RelayMessage::Put {
            v: if v2 { 2 } else { 1 },
            kind: self.kind.clone(),
            target: self.target.to_string(),
            payload: encode_base64url(&self.payload),
            suite: v2.then(|| self.suite.clone()),
            ttl_ms: (v2 && !signed).then_some(self.ttl_ms),
            slot: self.slot.clone(),
            app: self.app.clone(),
            proof: self.proof.clone(),
            admission: None,
        })
    }
}

/// a refusal that will not change for this kind while the relay runs: never ask it again.
fn unusable(reason: Option<RelayAckReason>) -> bool {
    matches!(
        reason,
        Some(
            RelayAckReason::KindNotAllowed
                | RelayAckReason::SuiteNotAllowed
                | RelayAckReason::TooLarge
                | RelayAckReason::AppNotAllowed
        )
    )
}

/// hands `item` to up to [`MAX_RELAYS`] relays; returns the apps whose relay stored it (or held
/// it already), each once, in the order they acked; an empty name for the hub that delivered
/// the request an answer is for.
pub(in crate::peer::core) async fn hand_off_item(
    ctx: &Context,
    item: &PreparedItem,
) -> Result<Vec<String>, PeerError> {
    let Some(_options) = relay_options(ctx) else {
        return Ok(Vec::new());
    };
    let target = match &item.target {
        RelayTarget::Peer(peer) => Some(peer),
        _ => None,
    };
    let stored = super::super::settings::load(ctx.options.store.as_ref()).await?;
    let snapshot = ctx
        .read(peer_scope(ctx, stored.peers.iter().chain(target)))
        .await?;
    let refused = ctx.relay_refused.lock().unwrap().clone();
    let own_hubs = matches!(
        item.kind.as_str(),
        "haruspex:friend-request" | "haruspex:friend-outcome"
    );
    let mut relays: Vec<(Option<String>, PeerKey)> =
        candidates(ctx, &item.target, item.app.as_deref(), own_hubs)
            .await?
            .into_iter()
            .map(|(app, relay)| (Some(app), relay))
            .collect();
    // an answer also goes back to the hub that delivered its request, which holds it for a
    // requester with a role there whether or not this peer has one.
    if item.kind == "haruspex:friend-outcome" {
        let via = target.and_then(|target| {
            snapshot
                .pending_requests
                .iter()
                .filter(|request| {
                    request.envelope.deleted_at.is_none() && &request.body.from.key == target
                })
                .filter_map(|request| request.body.relayed_by.clone())
                .next_back()
        });
        if let Some(via) =
            via.filter(|via| via != ctx.key() && !relays.iter().any(|(_, relay)| relay == via))
        {
            relays.push((None, via));
        }
    }
    let relays = relays
        .into_iter()
        .filter(|(_, peer)| !refused.contains(&(peer.clone(), item.kind.clone())));
    let expected_id = item.id();
    let mut accepted: Vec<String> = Vec::new();
    for (app, relay) in relays.take(MAX_RELAYS) {
        let item = PreparedItem {
            app: app.clone(),
            ..item.clone()
        };
        let app = app.unwrap_or_default();
        let avatar = if matches!(
            stored.reachability.unwrap_or(ctx.options.reachability),
            Reachability::Nobody
        ) {
            None
        } else {
            ctx.offered_avatar(&relay, &snapshot).await?
        };
        let (device, stream) = match ctx.dial_identity_device(&relay).await {
            Ok((device, stream)) => (device, super::super::ClosingStream(stream)),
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
                capabilities: ctx
                    .profile_capabilities(super::exchange_capabilities(ctx), Some(&relay))
                    .await?,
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
            ctx.observe_version(&relay, &capabilities);
            ctx.observe_avatar_reply(&relay, &device, &capabilities, avatar_blob_id);
            let Some(put) = capabilities
                .features
                .get(RELAY_ITEMS_FEATURE)
                .and_then(|version| item.put(*version))
            else {
                return Ok(());
            };
            stream.send(encode(&put)?).await?;
            let Some(frame) = stream.next_frame().await? else {
                return Ok(());
            };
            let WireMessage::Relay(RelayMessage::Ack {
                id, result, reason, ..
            }) = decode(&frame)?
            else {
                return Ok(());
            };
            if id != expected_id {
                return Ok(());
            }
            if result != RelayAckResult::Refused {
                if !accepted.contains(&app) {
                    accepted.push(app.clone());
                }
                return Ok(());
            }
            if unusable(reason) {
                ctx.relay_refused
                    .lock()
                    .unwrap()
                    .insert((relay.clone(), item.kind.clone()));
            }
            ctx.finding(
                "relay_refused",
                format!(
                    "a relay refused to hold an item: {}",
                    reason
                        .and_then(|reason| serde_json::to_value(reason).ok())
                        .and_then(|reason| reason.as_str().map(str::to_owned))
                        .unwrap_or_else(|| "no reason".to_owned())
                ),
            );
            Ok(())
        }
        .await;
        stream.close();
        result?;
    }
    Ok(accepted)
}

/// the stored form of a prepared item, the payload as base64url.
#[derive(Serialize, Deserialize)]
struct Prepared {
    kind: String,
    suite: String,
    target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    slot: Option<String>,
    ttl_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    app: Option<String>,
    payload: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    proof: Option<RelayProof>,
}

impl Prepared {
    fn item(self) -> Option<PreparedItem> {
        Some(PreparedItem {
            kind: self.kind,
            suite: self.suite,
            target: self.target.parse().ok()?,
            slot: self.slot,
            ttl_ms: self.ttl_ms,
            app: self.app,
            payload: base64url_decode(&self.payload)?,
            proof: self.proof,
        })
    }
}

async fn write_prepared(
    tx: &mut dyn SocialTransaction,
    id: &RecordId,
    value: Value,
    now: UnixMillis,
    deleted: bool,
) -> Result<(), PeerError> {
    let before = tx.load_opaque(PREPARED, id, PREPARED_LIMITS).await?;
    let row = OpaqueSocialRecord::new(
        PREPARED.into(),
        id.clone(),
        before.as_ref().map_or(0, |row| row.revision + 1),
        now.get(),
        deleted.then_some(now.get()),
        1,
        value,
    )
    .map_err(PeerError::Invalid)?;
    tx.compare_exchange_opaque(
        PREPARED,
        id,
        before.map(|row| row.revision),
        row,
        PREPARED_LIMITS,
    )
    .await?;
    Ok(())
}

/// keeps `item` in the relay outbox until one relay acks it or its ttl ends; tries at once.
async fn enqueue(ctx: &Arc<Context>, item: PreparedItem) -> Result<OutboxItem, PeerError> {
    ctx.outbox_start().await?;
    let id = item.id();
    let key = RecordId::new(&id).map_err(PeerError::Invalid)?;
    let now = ctx.options.clock.now();
    let expires_at = UnixMillis::new(
        now.get()
            .saturating_add(i64::try_from(item.ttl_ms).unwrap_or(i64::MAX))
            .min(crate::social::MAX_UNIX_MILLIS),
    )
    .map_err(PeerError::Invalid)?;
    let stored = Prepared {
        kind: item.kind,
        suite: item.suite,
        target: item.target.to_string(),
        slot: item.slot,
        ttl_ms: item.ttl_ms,
        app: item.app,
        payload: encode_base64url(&item.payload),
        proof: item.proof,
    };
    // assumption: a locator names no peer, so its outbox row is filed under this peer.
    let target = match &item.target {
        RelayTarget::Peer(peer) => peer.clone(),
        _ => ctx.key().clone(),
    };
    let mut tx = ctx.options.store.begin().await?;
    let staged = async {
        let queued = ctx
            .outbox_insert(
                tx.as_mut(),
                OutboxDraft {
                    id: id.clone(),
                    kind: RELAY_OUTBOX.into(),
                    target,
                    payload_ref: id.clone(),
                    expires_at: Some(expires_at),
                },
            )
            .await?;
        write_prepared(
            tx.as_mut(),
            &key,
            serde_json::to_value(&stored)?,
            now,
            false,
        )
        .await?;
        Ok::<_, PeerError>(queued)
    }
    .await;
    let queued = match staged {
        Ok(queued) => {
            tx.commit().await?;
            queued
        }
        Err(error) => {
            tx.rollback().await;
            return Err(error);
        }
    };
    ctx.outbox_committed(queued).await
}

/// the relay outbox's retry triggers besides its schedule: a relay arrived, the watcher ticked.
pub(in crate::peer::core) fn retry(ctx: &Arc<Context>) {
    ctx.fire(Timer::OutboxReachable(None, Some(RELAY_OUTBOX.into())));
}

impl PeerCore {
    /// hands a prepared (sealed) item to relays through the outbox, which keeps it until one
    /// relay acks it or its ttl ends.
    pub async fn relay_hand_off(&self, item: PreparedItem) -> Result<OutboxItem, PeerError> {
        enqueue(&self.inner, item).await
    }
}

pub(in crate::peer::core) struct RelayOutbox;

async fn forget(ctx: &Context, id: &str) -> Result<(), PeerError> {
    let key = RecordId::new(id).map_err(PeerError::Invalid)?;
    let mut tx = ctx.options.store.begin().await?;
    let result = write_prepared(tx.as_mut(), &key, json!({}), ctx.options.clock.now(), true).await;
    match result {
        Ok(()) => Ok(tx.commit().await?),
        Err(error) => {
            tx.rollback().await;
            Err(error)
        }
    }
}

#[async_trait]
impl OutboxHandler for RelayOutbox {
    async fn send(&self, ctx: &Context, item: &OutboxItem) -> OutboxDelivery {
        let loaded = async {
            let key = RecordId::new(&item.payload_ref).map_err(PeerError::Invalid)?;
            let mut tx = ctx.options.store.begin().await?;
            let row = tx.load_opaque(PREPARED, &key, PREPARED_LIMITS).await;
            tx.rollback().await;
            Ok::<_, PeerError>(
                row?.filter(|row| row.deleted_at.is_none())
                    .and_then(|row| serde_json::from_value::<Prepared>(row.value).ok())
                    .and_then(Prepared::item),
            )
        }
        .await;
        let prepared = match loaded {
            Ok(Some(prepared)) => prepared,
            Ok(None) => return OutboxDelivery::Cancelled,
            Err(error) => return OutboxDelivery::Retry(error.to_string()),
        };
        match hand_off_item(ctx, &prepared).await {
            Ok(apps) if apps.is_empty() => OutboxDelivery::Retry("no relay held the item".into()),
            Ok(_) => {
                if let Err(error) = forget(ctx, &item.payload_ref).await {
                    ctx.finding("relay_outbox_failed", error);
                }
                OutboxDelivery::Accepted
            }
            Err(error) => OutboxDelivery::Retry(error.to_string()),
        }
    }

    async fn cancel(
        &self,
        ctx: &Context,
        tx: &mut dyn SocialTransaction,
        item: &OutboxItem,
    ) -> Result<(), PeerError> {
        let key = RecordId::new(&item.payload_ref).map_err(PeerError::Invalid)?;
        write_prepared(tx, &key, json!({}), ctx.options.clock.now(), true).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(kind: &str, suite: &str) -> PreparedItem {
        PreparedItem {
            kind: kind.into(),
            suite: suite.into(),
            target: RelayTarget::Locator([7; 32]),
            slot: None,
            ttl_ms: 1000,
            app: None,
            payload: b"a".to_vec(),
            proof: None,
        }
    }

    #[test]
    fn a_v1_relay_only_carries_friend_kinds() {
        let friend = item("haruspex:friend-request", "none");
        assert!(matches!(
            friend.put(1),
            Some(RelayMessage::Put {
                v: 1,
                suite: None,
                ttl_ms: None,
                ..
            })
        ));
        assert!(matches!(
            friend.put(2),
            Some(RelayMessage::Put {
                v: 2,
                ttl_ms: None,
                ..
            })
        ));
        let sealed = item("haruspex:mls", "mls-1");
        assert!(sealed.put(1).is_none());
        assert!(matches!(
            sealed.put(2),
            Some(RelayMessage::Put {
                v: 2,
                ttl_ms: Some(1000),
                ..
            })
        ));
    }
}
