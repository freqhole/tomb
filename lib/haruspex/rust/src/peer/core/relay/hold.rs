//! the relay's side: holding a put under its kind's registry row, and answering get, list,
//! retract, purge, forget and info. a write-key kind (backup slots) is held under a signed proof
//! and the storing identity's hub class.

use crate::{
    identity::{signing::base64url_decode, verify_signature, PeerKey, Signature},
    protocol::{
        RelayAckReason, RelayAckResult, RelayApps, RelayAppsAny, RelayClass, RelayGetBy,
        RelayKindLimits, RelayListingEntry, RelayMessage, RelayProof, RelayPurgeScope,
        RelayWireItem, MAX_RELAY_LIST, RELAY_ITEMS_VERSION,
    },
    relay::{
        forget_proof_bytes, put_proof_bytes, relay_header_aad, relay_item_id, relay_kind,
        retract_proof_bytes, row_policy, PurgeScope, RelayClassRule, RelayDelivery, RelayHandOver,
        RelayHoldFor, RelayItem, RelayMode, RelayPutResult, RelayRefusal, RelayStore, RelayTarget,
        RelayTargetForm, SlotBinding, VerifiedProof, RELAY_KINDS,
    },
    social::{SignedOriginVerifier, UnixMillis, MAX_UNIX_MILLIS},
};

use super::super::{Context, PeerError, PeerRelayOptions};
use super::{
    encode_base64url, event_peer, evidence, live_friend, peer_scope, read_friend_payload, refused,
    relay_options, request_deadline,
};

/// the most a `relay-limits` number may carry.
const MAX_SAFE: u64 = (1 << 53) - 1;

fn after(now: UnixMillis, ms: u64) -> UnixMillis {
    UnixMillis::new(
        now.get()
            .saturating_add(i64::try_from(ms).unwrap_or(i64::MAX))
            .min(MAX_UNIX_MILLIS),
    )
    .expect("clamped to the safe range")
}

fn friend_kind(kind: &str) -> bool {
    matches!(kind, "haruspex:friend-request" | "haruspex:friend-outcome")
}

/// the class a write-key kind is held under for `from`: the hook's name, else `friend` on a
/// friend relay; `Ok(None)` on a hub that cannot name anyone's class (the row's caps alone).
// assumption (CHAT): a class the hook names but the table lacks, or a hub hook that knows no
// class for `from` (`unknown`), holds nothing, refused `quota_bytes`.
fn storing_class<'a>(
    options: &'a PeerRelayOptions,
    from: &PeerKey,
) -> Result<Option<(String, &'a RelayClassRule)>, RelayAckReason> {
    let hub = &options.hub;
    let name = hub
        .classify
        .as_ref()
        .and_then(|classify| classify(from))
        .or_else(|| (hub.policy.mode == RelayMode::Friend).then(|| "friend".to_owned()));
    match name {
        Some(name) => match hub.policy.class(&name) {
            Some(rule) => Ok(Some((name, rule))),
            None => Err(RelayAckReason::QuotaBytes),
        },
        None if hub.classify.is_some() => Err(RelayAckReason::QuotaBytes),
        None => Ok(None),
    }
}

/// checks a write-key put's signature against the bound key, or the one it names at the first
/// put. the store then applies the binding, `seq` and floor rules.
async fn verify_put(
    ctx: &Context,
    store: &dyn RelayStore,
    header: &[u8],
    payload: &[u8],
    locator: &[u8; 32],
    kind: &str,
    proof: &RelayProof,
) -> Result<Result<(VerifiedProof, Option<SlotBinding>), RelayAckReason>, PeerError> {
    let write_pub = match proof.write_pub.as_deref().map(PeerKey::parse) {
        None => None,
        Some(Ok(key)) => Some(key),
        Some(Err(_)) => return Ok(Err(RelayAckReason::BadProof)),
    };
    let bound = store.slot(kind, locator).await?;
    let Some(key) = bound
        .as_ref()
        .map(|bound| &bound.write_pub)
        .or(write_pub.as_ref())
    else {
        return Ok(Err(RelayAckReason::BadProof));
    };
    let signed = ctx.key().canonical_text().ok().and_then(|relay| {
        put_proof_bytes(
            &relay,
            header,
            payload,
            proof.seq,
            proof.write_pub.as_deref(),
        )
    });
    if !signed.is_some_and(|bytes| verify_signature(key, &bytes, &proof.sig)) {
        return Ok(Err(RelayAckReason::BadProof));
    }
    Ok(Ok((VerifiedProof::new(write_pub, proof.seq), bound)))
}

/// a retract by slot: removes the item and consumes the next sequence atomically.
async fn retract_slot(
    ctx: &Context,
    store: &dyn RelayStore,
    kind: Option<String>,
    slot: Option<String>,
    target: Option<String>,
    proof: Option<RelayProof>,
) -> Result<u64, PeerError> {
    let (Some(kind), Some(slot), Some(text), Some(proof)) = (kind, slot, target, proof) else {
        return Ok(0);
    };
    let Ok(RelayTarget::Locator(locator)) = text.parse::<RelayTarget>() else {
        return Ok(0);
    };
    let now = ctx.options.clock.now();
    store.expire(now).await?;
    let Some(bound) = store.slot(&kind, &locator).await? else {
        return Ok(0);
    };
    let signed = ctx
        .key()
        .canonical_text()
        .ok()
        .and_then(|relay| retract_proof_bytes(&relay, &text, proof.seq));
    if proof.seq <= bound.seq
        || !signed.is_some_and(|bytes| verify_signature(&bound.write_pub, &bytes, &proof.sig))
    {
        return Ok(0);
    }
    Ok(store
        .retract_slot(&kind, &locator, &slot, &bound.write_pub, proof.seq, now)
        .await?)
}

/// holds a put in the contract's refusal order: kind, suite, target form, size, ttl, the handing
/// peer and its class, the write-key proof and floor, then the per-kind and store caps. `None`:
/// drop the stream (a forged friend statement).
pub(in crate::peer::core) async fn hold(
    ctx: &Context,
    from: &PeerKey,
    put: RelayMessage,
) -> Result<Option<RelayMessage>, PeerError> {
    let RelayMessage::Put {
        v,
        kind,
        target: target_text,
        payload,
        suite,
        ttl_ms,
        slot,
        proof,
        ..
    } = put
    else {
        return Ok(None);
    };
    let Some(options) = relay_options(ctx) else {
        return Ok(None);
    };
    let payload = base64url_decode(&payload)
        .ok_or(PeerError::Invalid("relay payload is not valid base64url"))?;
    let id = relay_item_id(&kind, &payload);
    let ack = |result, reason, granted_ttl_ms: Option<u64>, retry_after_ms: Option<u64>| {
        Some(RelayMessage::Ack {
            v,
            id: id.clone(),
            result,
            reason,
            granted_ttl_ms: granted_ttl_ms.filter(|_| v >= 2),
            retry_after_ms: retry_after_ms.filter(|_| v >= 2),
        })
    };
    let refuse = |reason| ack(RelayAckResult::Refused, Some(reason), None, None);
    let Some(row) = relay_kind(&kind) else {
        return Ok(refuse(RelayAckReason::KindNotAllowed));
    };
    let suite = suite.unwrap_or_else(|| "none".to_owned());
    if !row.suites.contains(&suite.as_str()) {
        return Ok(refuse(RelayAckReason::SuiteNotAllowed));
    }
    let Ok(target) = target_text.parse::<RelayTarget>() else {
        return Ok(refuse(RelayAckReason::Invalid));
    };
    if matches!(target, RelayTarget::Locator(_)) != (row.target == RelayTargetForm::Locator) {
        return Ok(refuse(RelayAckReason::TargetNotAllowed));
    }
    if let (RelayTargetForm::Device, RelayTarget::Peer(device)) = (row.target, &target) {
        if options.store.forgotten(device).await? {
            return Ok(refuse(RelayAckReason::TargetNotAllowed));
        }
    }
    if payload.len() as u64 > row.caps.max_payload_bytes {
        return Ok(refuse(RelayAckReason::TooLarge));
    }
    let now = ctx.options.clock.now();
    let friend = friend_kind(&kind);
    let mut author = from.clone();
    let holding = super::settings::holding_policy(ctx, options).await?;
    let mut expires_at = after(
        now,
        ttl_ms
            .or(row.caps.default_ttl_ms)
            .unwrap_or(row.caps.max_ttl_ms)
            .min(row.caps.max_ttl_ms),
    );
    if let (true, RelayTarget::Peer(peer)) = (friend, &target) {
        let item = read_friend_payload(&kind, &payload, from, peer)?.filter(|item| {
            evidence(item).is_ok_and(|proof| {
                SignedOriginVerifier
                    .verify_evidence(&proof, &item.binding, None, &[])
                    .is_some()
            })
        });
        let Some(item) = item else {
            ctx.finding(
                "friend_proof_invalid",
                "a held friend statement with invalid proof was dropped",
            );
            return Ok(None);
        };
        author = event_peer(&item.binding.event).clone();
        expires_at =
            request_deadline(&item.binding.event).unwrap_or_else(|| after(now, holding.max_ttl_ms));
    }
    if holding.hold_for == RelayHoldFor::Nobody {
        return Ok(refuse(RelayAckReason::PolicyOff));
    }
    let write_key = row.hand_over == RelayHandOver::WriteKeyOnHub;
    // a hub holds a write-key kind for anyone; every other kind is held for live friends.
    if !write_key || options.hub.policy.mode == RelayMode::Friend {
        let sender = ctx.read(peer_scope(ctx, [from])).await?;
        if !live_friend(&sender, from) {
            return Ok(refuse(RelayAckReason::NotAFriend));
        }
    }
    let policy = if friend {
        holding
    } else if write_key {
        match storing_class(options, from) {
            Ok(class) => {
                options
                    .hub
                    .policy
                    .class_policy(&holding, row, class.map(|(_, rule)| rule))
            }
            Err(reason) => return Ok(refuse(reason)),
        }
    } else {
        row_policy(&holding, row)
    };
    let mut verified = None;
    if write_key {
        let Some(proof) = &proof else {
            return Ok(refuse(RelayAckReason::BadProof));
        };
        // assumption (CHAT): a write-key put names its slot; one without is `invalid`.
        let (Some(slot), RelayTarget::Locator(locator)) = (&slot, &target) else {
            return Ok(refuse(RelayAckReason::Invalid));
        };
        options.store.expire(now).await?;
        let header = relay_header_aad(&suite, &kind, &target_text, Some(slot));
        match verify_put(
            ctx,
            options.store.as_ref(),
            &header,
            &payload,
            locator,
            &kind,
            proof,
        )
        .await?
        {
            Ok(checked) => verified = Some(checked),
            Err(reason) => return Ok(refuse(reason)),
        }
    }
    if !friend {
        let held = options.store.for_target(&target, usize::MAX).await?;
        let same = || {
            held.iter().filter(|other| {
                other.kind == kind
                    && !(slot.is_some()
                        && other.slot == slot
                        && (verified.is_some() || &other.handed_by == from))
            })
        };
        if !held.iter().any(|other| other.id == id) {
            if same().count() as u64 >= row.caps.max_items_per_target {
                return Ok(refuse(RelayAckReason::TooManyForTarget));
            }
            let bytes: usize = same().map(|other| other.payload.len()).sum();
            if row
                .caps
                .max_bytes_per_target
                .is_some_and(|cap| (bytes + payload.len()) as u64 > cap)
            {
                return Ok(refuse(RelayAckReason::QuotaBytes));
            }
        }
    }
    let mut item = RelayItem::new(kind, target, author, payload, expires_at, from.clone(), now);
    item.suite = suite;
    item.slot = slot;
    let granted = item
        .expires_at
        .get()
        .min(after(now, policy.max_ttl_ms).get())
        .saturating_sub(now.get());
    let result = match &verified {
        Some((proof, _)) => options.store.bind_and_put(&item, proof, &policy).await?,
        None => options.store.put(&item, &policy).await?,
    };
    Ok(match result {
        RelayPutResult::Stored => ack(
            RelayAckResult::Stored,
            None,
            u64::try_from(granted).ok(),
            None,
        ),
        RelayPutResult::Duplicate => ack(RelayAckResult::Duplicate, None, None, None),
        RelayPutResult::Refused {
            reason: RelayRefusal::RateLimited,
        } => ack(
            RelayAckResult::Refused,
            Some(RelayAckReason::RateLimited),
            None,
            verified
                .as_ref()
                .and_then(|(_, bound)| bound.as_ref())
                .map(|bound| bound.retry_after_ms(policy.slot_floor_ms.unwrap_or(0), now)),
        ),
        RelayPutResult::Refused { reason } => refuse(refused(reason)),
    })
}

fn wire(item: RelayItem, now: UnixMillis) -> RelayWireItem {
    RelayWireItem {
        id: item.id,
        kind: item.kind,
        payload: encode_base64url(&item.payload),
        suite: Some(item.suite),
        slot: item.slot,
        remaining_ttl_ms: u64::try_from(item.expires_at.get() - now.get()).ok(),
    }
}

/// answers get, list, retract, purge and info. the asker is the target of what it reads or
/// purges: its identity or the device it speaks from. `None`: not a request this serves.
/// drops and refuses the device-addressed kinds held for `device` when it signed the forget; a
/// bad signature changes nothing. identity-addressed items stay: the first device's key is the
/// identity's too.
async fn forget(
    ctx: &Context,
    store: &dyn RelayStore,
    device: &str,
    sig: &Signature,
) -> Result<u64, PeerError> {
    let Ok(key) = PeerKey::parse(device) else {
        return Ok(0);
    };
    let signed = ctx
        .key()
        .canonical_text()
        .ok()
        .and_then(|relay| forget_proof_bytes(&relay, device));
    if !signed.is_some_and(|bytes| verify_signature(&key, &bytes, sig)) {
        return Ok(0);
    }
    let kinds: Vec<&str> = RELAY_KINDS
        .iter()
        .filter(|row| row.target == RelayTargetForm::Device)
        .map(|row| row.kind)
        .collect();
    Ok(store.forget(&key, &kinds).await?)
}

pub(in crate::peer::core) async fn serve(
    ctx: &Context,
    from: &PeerKey,
    device: &PeerKey,
    message: RelayMessage,
) -> Result<Option<RelayMessage>, PeerError> {
    let Some(options) = relay_options(ctx) else {
        return Ok(None);
    };
    let store = options.store.as_ref();
    let now = ctx.options.clock.now();
    store.expire(now).await?;
    let mut mine = vec![RelayTarget::Peer(from.clone())];
    if device != from {
        mine.push(RelayTarget::Peer(device.clone()));
    }
    let reply = match message {
        RelayMessage::Get { by, .. } => {
            let mut items = Vec::new();
            match by {
                RelayGetBy::Id { ids } => {
                    for target in &mine {
                        items.extend(store.get(target, &ids).await?);
                    }
                }
                RelayGetBy::Locator { kind, target } => {
                    if let Ok(target @ RelayTarget::Locator(_)) = target.parse() {
                        items.extend(
                            store
                                .for_target(&target, crate::protocol::MAX_RELAY_BATCH)
                                .await?
                                .into_iter()
                                .filter(|item| item.kind == kind),
                        );
                    }
                }
            }
            RelayMessage::Items {
                v: 2,
                items: items.into_iter().map(|item| wire(item, now)).collect(),
            }
        }
        RelayMessage::List { after, limit, .. } => {
            let limit = limit.map_or(MAX_RELAY_LIST, |limit| {
                usize::try_from(limit).map_or(MAX_RELAY_LIST, |limit| limit.min(MAX_RELAY_LIST))
            });
            // a cursor names an item of one of the asker's targets; the page resumes there.
            let mut start = (0, None);
            if let Some(after) = after {
                for (index, target) in mine.iter().enumerate() {
                    if !store
                        .get(target, std::slice::from_ref(&after))
                        .await?
                        .is_empty()
                    {
                        start = (index, Some(after));
                        break;
                    }
                }
            }
            let mut held = Vec::new();
            for (index, target) in mine.iter().enumerate().skip(start.0) {
                let cursor = start.1.as_deref().filter(|_| index == start.0);
                held.extend(store.list(target, cursor, limit + 1 - held.len()).await?);
                if held.len() > limit {
                    break;
                }
            }
            let next = (held.len() > limit).then(|| held[limit - 1].id.clone());
            held.truncate(limit);
            RelayMessage::Listing {
                v: 2,
                entries: held
                    .into_iter()
                    .map(|item| RelayListingEntry {
                        size: item.payload.len() as u64,
                        remaining_ttl_ms: u64::try_from(item.expires_at.get() - now.get())
                            .unwrap_or_default(),
                        id: item.id,
                        kind: item.kind,
                        suite: item.suite,
                        slot: item.slot,
                    })
                    .collect(),
                next,
            }
        }
        RelayMessage::Retract {
            ids,
            kind,
            slot,
            target,
            proof,
            ..
        } => RelayMessage::Removed {
            v: 2,
            removed: match ids {
                Some(ids) => store.retract(from, &ids).await?,
                None => retract_slot(ctx, store, kind, slot, target, proof).await?,
            },
        },
        RelayMessage::Purge { scope, .. } => {
            let peer = match &scope {
                RelayPurgeScope::Mine(_) => None,
                RelayPurgeScope::HandedBy { handed_by } => match PeerKey::parse(handed_by) {
                    Ok(peer) => Some(peer),
                    Err(_) => return Ok(Some(RelayMessage::Removed { v: 2, removed: 0 })),
                },
            };
            let mut removed = 0;
            for target in mine {
                removed += store
                    .purge(match &peer {
                        None => PurgeScope::Target(target),
                        Some(peer) => PurgeScope::HandedBy {
                            target,
                            peer: peer.clone(),
                        },
                    })
                    .await?;
            }
            RelayMessage::Removed { v: 2, removed }
        }
        RelayMessage::Forget { device, sig, .. } => RelayMessage::Removed {
            v: 2,
            removed: forget(ctx, store, &device, &sig).await?,
        },
        RelayMessage::Info { .. } => {
            let holding = super::settings::holding_policy(ctx, options).await?;
            let friend = holding.hold_for == RelayHoldFor::Friends
                && live_friend(&ctx.read(peer_scope(ctx, [from])).await?, from);
            let on_hub = options.hub.policy.mode == RelayMode::Hub;
            let class = storing_class(options, from);
            RelayMessage::Limits {
                v: 2,
                class: if on_hub {
                    RelayClass::Hub
                } else {
                    RelayClass::Friend
                },
                relay_version: RELAY_ITEMS_VERSION,
                apps: options
                    .hosted_apps
                    .as_ref()
                    .map_or(RelayApps::Any(RelayAppsAny::Any), |apps| {
                        RelayApps::Only(apps.clone())
                    }),
                kinds: RELAY_KINDS
                    .iter()
                    .map(|row| {
                        let write_key = row.hand_over == RelayHandOver::WriteKeyOnHub;
                        let (allowed, policy) = if friend_kind(row.kind) {
                            (friend, holding.clone())
                        } else if write_key {
                            let policy = class.as_ref().ok().map(|class| {
                                options.hub.policy.class_policy(
                                    &holding,
                                    row,
                                    class.as_ref().map(|(_, rule)| *rule),
                                )
                            });
                            let allowed = holding.hold_for == RelayHoldFor::Friends
                                && policy.is_some()
                                && (on_hub || friend);
                            (allowed, policy.unwrap_or_else(|| row_policy(&holding, row)))
                        } else {
                            (friend, row_policy(&holding, row))
                        };
                        let limits = RelayKindLimits {
                            allowed,
                            suites: row.suites.iter().map(|suite| (*suite).to_owned()).collect(),
                            max_payload_bytes: policy
                                .max_payload_bytes
                                .min(row.caps.max_payload_bytes)
                                .min(MAX_SAFE),
                            max_ttl_ms: policy.max_ttl_ms.min(row.caps.max_ttl_ms).min(MAX_SAFE),
                            slots: row.delivery != RelayDelivery::Queue,
                            quota_remaining: None,
                        };
                        (row.kind.to_owned(), limits)
                    })
                    .collect(),
                // assumption (CHAT): the asker hears its class only when the hook named it; a
                // friend relay's default `friend` is no news about the asker.
                asker_class: options
                    .hub
                    .classify
                    .as_ref()
                    .and(class.ok().flatten())
                    .map(|(name, _)| name),
            }
        }
        _ => return Ok(None),
    };
    Ok(Some(reply))
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::relay::{MemoryRelayStore, RelayHub, RelayHubPolicy};

    fn options(mode: RelayMode, classify: Option<&'static str>) -> PeerRelayOptions {
        let mut options = PeerRelayOptions::new(Arc::new(MemoryRelayStore::default()));
        options.hub = RelayHub {
            policy: RelayHubPolicy {
                mode,
                ..RelayHubPolicy::default()
            },
            classify: classify.map(|name| -> crate::relay::RelayClassify {
                Arc::new(move |_: &PeerKey| (name != "none").then(|| name.to_owned()))
            }),
        };
        options
    }

    #[test]
    fn a_class_applies_only_when_the_relay_can_name_it() {
        let from = PeerKey::parse(&format!("ed25519-v1:{}", "ab".repeat(32))).unwrap();
        let named = |mode, classify| {
            storing_class(&options(mode, classify), &from)
                .map(|class| class.map(|(name, rule)| (name, rule.max_bytes)))
        };
        assert_eq!(
            named(RelayMode::Friend, None),
            Ok(Some(("friend".to_owned(), Some(250_000_000))))
        );
        assert_eq!(named(RelayMode::Hub, None), Ok(None));
        assert_eq!(
            named(RelayMode::Hub, Some("visitor")),
            Ok(Some(("visitor".to_owned(), Some(25_000_000))))
        );
        assert_eq!(
            named(RelayMode::Hub, Some("admin")),
            Ok(Some(("admin".to_owned(), None)))
        );
        assert_eq!(
            named(RelayMode::Hub, Some("none")),
            Err(RelayAckReason::QuotaBytes)
        );
        assert_eq!(
            named(RelayMode::Hub, Some("unknown")),
            Err(RelayAckReason::QuotaBytes)
        );
    }
}
