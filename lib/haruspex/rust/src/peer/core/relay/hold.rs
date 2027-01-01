//! the relay's side: holding a put under its kind's registry row, and answering get, list,
//! retract, purge, forget and info. a write-key kind (backup slots) is held under a signed proof
//! and the storing identity's live role on at least one hosted app. a key with no role of its own
//! that is an active linked device of a person with one puts under that person's role and caps.

use crate::{
    acl::{store::ResourceRelayHoldFor, Resource, Role},
    error::StoreError,
    identity::{signing::base64url_decode, verify_signature, PeerKey, Signature},
    inbox::InboxStore,
    protocol::{
        RelayAckReason, RelayAckResult, RelayApps, RelayClass, RelayGetBy, RelayKindLimits,
        RelayListingEntry, RelayMessage, RelayProof, RelayPurgeScope, RelayWireItem,
        MAX_RELAY_LIST, RELAY_ITEMS_VERSION,
    },
    relay::{
        forget_proof_bytes, put_proof_bytes, relay_header_aad, relay_item_id, relay_kind,
        retract_proof_bytes, row_policy, PurgeScope, RelayDelivery, RelayHoldFor, RelayItem,
        RelayKindRow, RelayPolicy, RelayPutResult, RelayRefusal, RelayStore, RelayTarget,
        RelayTargetForm, SlotBinding, VerifiedProof, RELAY_KINDS,
    },
    social::{SignedOriginVerifier, UnixMillis, MAX_UNIX_MILLIS},
};

use super::super::{Context, PeerError, PeerRelayOptions};
use super::{
    encode_base64url, event_peer, evidence, hosts_apps, read_friend_payload, refused,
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

pub(super) fn friend_kind(kind: &str) -> bool {
    matches!(kind, "haruspex:friend-request" | "haruspex:friend-outcome")
}

const DAY_MS: u64 = 24 * 60 * 60 * 1000;
/// how long a friend statement is held when its target has a role on this hub.
const FRIEND_HOLD_MEMBER_MS: u64 = 30 * DAY_MS;
/// how long a friend statement is held when its target has no role on this hub.
const FRIEND_HOLD_STRANGER_MS: u64 = 7 * DAY_MS;

async fn app_role(
    ctx: &Context,
    options: &PeerRelayOptions,
    from: &PeerKey,
    app: &str,
    now: UnixMillis,
) -> Result<Result<Role, RelayAckReason>, PeerError> {
    let Some(host) = &ctx.options.resource_host else {
        return Ok(Err(RelayAckReason::AppNotAllowed));
    };
    let resource = Resource::app(app);
    let policy = match host.policy(&resource).await {
        Ok(policy) => policy,
        Err(StoreError::NotFound) => return Ok(Err(RelayAckReason::AppNotAllowed)),
        Err(error) => return Err(error.into()),
    };
    policy.validate()?;
    if options.policy.hold_for == RelayHoldFor::Nobody
        || policy.relay.unwrap_or_default().hold_for == ResourceRelayHoldFor::Nobody
    {
        return Ok(Err(RelayAckReason::PolicyOff));
    }
    Ok(host
        .live_role(&resource, from, now.get().div_euclid(1000))
        .await?
        .filter(|role| *role >= Role::Viewer)
        .ok_or(RelayAckReason::NotAMember))
}

/// the highest live role the asker has across the hosted apps whose hold setting is not off,
/// or `None`. used for puts that name no app (backups) and for the info reply.
pub(super) async fn best_role(
    ctx: &Context,
    options: &PeerRelayOptions,
    from: &PeerKey,
    now: UnixMillis,
) -> Result<Option<Role>, PeerError> {
    let mut best = None;
    for app in options.hosted_apps() {
        if let Ok(role) = app_role(ctx, options, from, app, now).await? {
            best = best.max(Some(role));
        }
    }
    Ok(best)
}

/// `key`'s live role on `app`, or its best role across the hosted apps when the put names none.
async fn role_for(
    ctx: &Context,
    options: &PeerRelayOptions,
    key: &PeerKey,
    app: Option<&str>,
    now: UnixMillis,
) -> Result<Result<Role, RelayAckReason>, PeerError> {
    Ok(match app {
        Some(app) => app_role(ctx, options, key, app, now).await?,
        None => best_role(ctx, options, key, now)
            .await?
            .ok_or(RelayAckReason::NotAMember),
    })
}

/// the role a put is held under and the person it is charged to: the handing key's own role,
/// else, for a key with none, the role of the person it is an active linked device of,
/// placed by the held signed device history the way a pull is. a removed, suspended or
/// contested device, or one this hub holds no history for, keeps `not_a_member`.
async fn put_role(
    ctx: &Context,
    options: &PeerRelayOptions,
    from: &PeerKey,
    app: Option<&str>,
    now: UnixMillis,
) -> Result<Result<(Role, PeerKey), RelayAckReason>, PeerError> {
    use super::super::devices::{AppDeviceIdentity, Sender};
    match role_for(ctx, options, from, app, now).await? {
        Err(RelayAckReason::NotAMember) => {}
        found => return Ok(found.map(|role| (role, from.clone()))),
    }
    let person = match ctx.resolve_device(from).await? {
        Sender::Unknown if hosts_apps(ctx) => match ctx.app_device_identity(from, None).await? {
            AppDeviceIdentity::Active(identity) if &identity != from => identity,
            _ => return Ok(Err(RelayAckReason::NotAMember)),
        },
        _ => return Ok(Err(RelayAckReason::NotAMember)),
    };
    Ok(role_for(ctx, options, &person, app, now)
        .await?
        .map(|role| (role, person)))
}

fn kind_policy(options: &PeerRelayOptions, row: &RelayKindRow, role: Option<Role>) -> RelayPolicy {
    let caps = if friend_kind(row.kind) {
        options.policy.clone()
    } else {
        row_policy(&options.policy, row)
    };
    let Some(role) = role else { return caps };
    options
        .hub
        .policy
        .role_policy(caps, role, row.hand_over.requires_write_key())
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

/// checks a sealed admission copy before holding it: authority-signed evidence that delegates
/// this hub, a copy sealed under it, and the authority's live role on the delegated app. the
/// copy's target is the authority's identity key, which alone may pull it. ok: the app the copy
/// is for, the caps and the expiry (the sealed deadline, within the kind's longest lifetime).
#[cfg(feature = "seal")]
async fn check_admission(
    ctx: &Context,
    options: &PeerRelayOptions,
    row: &RelayKindRow,
    (target, app, token): (&RelayTarget, Option<String>, Option<&str>),
    payload: &[u8],
    now: UnixMillis,
) -> Result<Result<(String, RelayPolicy, UnixMillis), RelayAckReason>, PeerError> {
    use crate::relay::admission::{deadline, offer::Offer, Scope, VerifiedBinding};
    let (Some(token), RelayTarget::Peer(authority)) = (token, target) else {
        return Ok(Err(RelayAckReason::BadProof));
    };
    let Some(app) = app else {
        return Ok(Err(RelayAckReason::AppNotAllowed));
    };
    let now_ms = u64::try_from(now.get()).unwrap_or_default();
    let scope = Scope {
        endpoint: authority.clone(),
        app: app.clone(),
    };
    let Ok(offer) = Offer::decode(token, &scope, now_ms) else {
        return Ok(Err(RelayAckReason::BadProof));
    };
    let relay = &offer.delegation.relay;
    if &relay.key != ctx.key() || !options.hosted_apps().contains(&relay.app) {
        return Ok(Err(RelayAckReason::AppNotAllowed));
    }
    let held = offer.selection().and_then(|selection| {
        VerifiedBinding::verify(
            &selection,
            (&offer.recipient, &offer.recipient_sig),
            (&offer.delegation, &offer.delegation_sig),
            now_ms,
        )?
        .check_held(payload, now_ms)
    });
    let Some(deadline) = held.ok().and_then(|()| deadline(payload)) else {
        return Ok(Err(RelayAckReason::BadProof));
    };
    let role = match app_role(ctx, options, authority, &relay.app, now).await? {
        Ok(role) => role,
        Err(reason) => return Ok(Err(reason)),
    };
    let deadline = UnixMillis::new(i64::try_from(deadline).unwrap_or(MAX_UNIX_MILLIS))
        .unwrap_or_else(|_| after(now, row.caps.max_ttl_ms));
    Ok(Ok((
        app,
        kind_policy(options, row, Some(role)),
        deadline.min(after(now, row.caps.max_ttl_ms)),
    )))
}

/// without the seal feature this hub holds no admission copies.
#[cfg(not(feature = "seal"))]
async fn check_admission(
    _ctx: &Context,
    _options: &PeerRelayOptions,
    _row: &RelayKindRow,
    _put: (&RelayTarget, Option<String>, Option<&str>),
    _payload: &[u8],
    _now: UnixMillis,
) -> Result<Result<(String, RelayPolicy, UnixMillis), RelayAckReason>, PeerError> {
    Ok(Err(RelayAckReason::KindNotAllowed))
}

/// holds a put in the contract's refusal order: kind, suite, target form, size, ttl, the handing
/// peer and its app role, the write-key proof and floor, then the per-kind and store caps. `None`:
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
        app,
        proof,
        admission,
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
            stored_seq: None,
            taken_down: None,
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
    if kind == crate::relay::admission::KIND {
        let checked = check_admission(
            ctx,
            options,
            row,
            (&target, app, admission.as_deref()),
            &payload,
            now,
        )
        .await?;
        let (app, policy, expires_at) = match checked {
            Ok(checked) => checked,
            Err(reason) => return Ok(refuse(reason)),
        };
        let mut item = RelayItem::new(
            kind,
            target,
            from.clone(),
            payload,
            expires_at,
            from.clone(),
            now,
        );
        item.suite = suite;
        let granted = item
            .expires_at
            .get()
            .min(after(now, policy.max_ttl_ms).get())
            .saturating_sub(now.get());
        // the hub cannot read the sealed request, so the per-applicant count is the depositing
        // device's.
        return Ok(
            match options
                .store
                .put_admission(&item, &policy, &app, from)
                .await?
            {
                RelayPutResult::Stored => ack(
                    RelayAckResult::Stored,
                    None,
                    u64::try_from(granted).ok(),
                    None,
                ),
                RelayPutResult::Duplicate => ack(RelayAckResult::Duplicate, None, None, None),
                RelayPutResult::Refused { reason } => refuse(refused(reason)),
            },
        );
    }
    let friend = friend_kind(&kind);
    let mut author = from.clone();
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
        expires_at = request_deadline(&item.binding.event)
            .unwrap_or_else(|| after(now, options.policy.max_ttl_ms));
    }
    // a write-key kind (backup slots) names no app: it is held for someone with a live role on
    // at least one hosted app that still holds, under that best role's caps and the hub's floor.
    // every other put needs a named hosted app and the sender's live role on it.
    let answer_back = match (&app, &target) {
        (None, RelayTarget::Peer(peer)) if kind == "haruspex:friend-outcome" => {
            options.policy.hold_for != RelayHoldFor::Nobody
                && best_role(ctx, options, peer, now).await?.is_some()
        }
        _ => false,
    };
    let mut charged = from.clone();
    let policy = match app {
        None if row.hand_over.requires_write_key() => {
            if options.policy.hold_for == RelayHoldFor::Nobody {
                return Ok(refuse(RelayAckReason::PolicyOff));
            }
            match put_role(ctx, options, from, None, now).await? {
                Ok((role, person)) => {
                    charged = person;
                    kind_policy(options, row, Some(role))
                }
                Err(reason) => return Ok(refuse(reason)),
            }
        }
        None if answer_back => {
            // an answer handed back to the hub that delivered its request names no app: it is
            // held for a requester with a role here.
            let mut policy = kind_policy(options, row, None);
            policy.max_ttl_ms = policy.max_ttl_ms.min(FRIEND_HOLD_MEMBER_MS);
            policy
        }
        app => {
            let Some(app) = app.filter(|app| options.hosted_apps().contains(app)) else {
                return Ok(refuse(RelayAckReason::AppNotAllowed));
            };
            // a friend statement is held 30 days for a target with a role on this hub and 7
            // days for anyone else.
            let target_member = match (&target, friend) {
                (RelayTarget::Peer(peer), true) => {
                    best_role(ctx, options, peer, now).await?.is_some()
                }
                _ => false,
            };
            let mut policy = match put_role(ctx, options, from, Some(&app), now).await? {
                Ok((role, person)) => {
                    charged = person;
                    kind_policy(options, row, Some(role))
                }
                // an answer goes back the way its request came: it is held for a target
                // with a role here even when the answering device has none.
                Err(RelayAckReason::NotAMember)
                    if kind == "haruspex:friend-outcome" && target_member =>
                {
                    kind_policy(options, row, None)
                }
                Err(reason) => return Ok(refuse(reason)),
            };
            if friend {
                policy.max_ttl_ms = policy.max_ttl_ms.min(if target_member {
                    FRIEND_HOLD_MEMBER_MS
                } else {
                    FRIEND_HOLD_STRANGER_MS
                });
            }
            policy
        }
    };
    let mut verified = None;
    if row.hand_over.requires_write_key() {
        let Some(proof) = &proof else {
            return Ok(refuse(RelayAckReason::BadProof));
        };
        // assumption: a write-key put names its slot; one without is `invalid`.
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
    // a linked device's put is held as its person's: the person is the author of a
    // non-friend item and its caps count against the person, while `handed_by` stays the device,
    // so a retract, a purge and the hub push check still see who handed it over.
    if !friend {
        author = charged.clone();
    }
    let mut item = RelayItem::new(kind, target, author, payload, expires_at, from.clone(), now);
    item.suite = suite;
    item.slot = slot;
    item.charged_to = (&charged != from).then_some(charged);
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
        // the stored sequence lets the writer retry above it; a bound slot holding nothing
        // was taken down, which a retry must not undo.
        RelayPutResult::Refused {
            reason: RelayRefusal::SlotConflict,
        } if v >= 2 => {
            let stored_seq = verified
                .as_ref()
                .and_then(|(_, bound)| bound.as_ref())
                .map(|bound| bound.seq);
            let held = options.store.for_target(&item.target, usize::MAX).await?;
            let taken_down = !held
                .iter()
                .any(|other| other.kind == item.kind && other.slot == item.slot);
            Some(RelayMessage::Ack {
                v,
                id: id.clone(),
                result: RelayAckResult::Refused,
                reason: Some(RelayAckReason::SlotConflict),
                granted_ttl_ms: None,
                retry_after_ms: None,
                stored_seq,
                taken_down: stored_seq.map(|_| taken_down),
            })
        }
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
                        items.extend(
                            store
                                .get(target, &ids)
                                .await?
                                .into_iter()
                                .filter(|item| item.kind != crate::relay::admission::KIND),
                        );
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
                // sealed admission copies leave only through the dedicated admission pull.
                held.extend(
                    store
                        .list(target, cursor, usize::MAX)
                        .await?
                        .into_iter()
                        .filter(|item| item.kind != crate::relay::admission::KIND)
                        .take(limit + 1 - held.len()),
                );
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
            let apps = options.hosted_apps();
            let best = best_role(ctx, options, from, now).await?;
            // explicit hosting is public by default; a registration can hide it without
            // changing which apps the relay holds for.
            let advertised = match ctx.inbox().list_apps().await {
                Ok(registered) => apps
                    .iter()
                    .filter(|app| {
                        !registered
                            .iter()
                            .any(|entry| &entry.app == *app && !entry.is_discoverable())
                    })
                    .cloned()
                    .collect(),
                Err(_) => Vec::new(),
            };
            RelayMessage::Limits {
                v: 2,
                class: RelayClass::Hub,
                relay_version: RELAY_ITEMS_VERSION,
                apps: RelayApps::Only(advertised),
                kinds: RELAY_KINDS
                    .iter()
                    .map(|row| {
                        let policy = kind_policy(options, row, best);
                        let limits = RelayKindLimits {
                            allowed: best.is_some(),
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
                asker_class: best.map(|role| role.as_str().to_owned()),
            }
        }
        _ => return Ok(None),
    };
    Ok(Some(reply))
}

#[cfg(test)]
#[cfg(feature = "test-utils")]
mod tests {
    use std::{
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        },
        time::Duration,
    };

    use super::*;
    use crate::{
        acl::{
            store::ResourceRelayPolicy, AdmissionReceipt, ResourceHost, ResourcePolicy, RoleGrant,
            Subject,
        },
        identity::Ed25519Signer,
        inbox::{AppEntry, AppPatch, AppVisibility},
        peer::{PeerCore, PeerOptions},
        relay::MemoryRelayStore,
        social::{MemorySocialStore, SenderProfile},
        testing::peer::{
            build_peer_world, parse_scenario, LoopbackNetwork, ManualClock, ScenarioStepper, SeqIds,
        },
    };

    /// `.0`: the app's hold setting is off. `.1`: the only identities with a role (everyone when none).
    #[derive(Default)]
    struct Host(AtomicBool, Option<Vec<PeerKey>>);

    #[async_trait::async_trait]
    impl ResourceHost for Host {
        async fn policy(&self, _: &Resource) -> Result<ResourcePolicy, StoreError> {
            let mut policy = ResourcePolicy::default();
            if self.0.load(Ordering::Relaxed) {
                policy.relay = Some(ResourceRelayPolicy {
                    hold_for: ResourceRelayHoldFor::Nobody,
                });
            }
            Ok(policy)
        }

        async fn standing(
            &self,
            resource: &Resource,
            identity: &PeerKey,
        ) -> Result<Option<RoleGrant>, StoreError> {
            if self
                .1
                .as_ref()
                .is_some_and(|members| !members.contains(identity))
            {
                return Ok(None);
            }
            Ok(Some(RoleGrant {
                subject: Subject::Identity {
                    identity_id: uuid::Uuid::nil(),
                },
                resource: resource.clone(),
                role: Role::Member,
                granted_by: "test".into(),
                granted_at: 0,
                expires_at: None,
                removed_at: None,
            }))
        }

        async fn admit(
            &self,
            _: &Resource,
            _: &PeerKey,
            _: Role,
            _: Option<i64>,
            _: AdmissionReceipt,
        ) -> Result<RoleGrant, StoreError> {
            unreachable!()
        }
    }

    async fn scenario(input: &str) {
        let scenario = parse_scenario(input).unwrap();
        let world = build_peer_world(&scenario).await.unwrap();
        let mut stepper = ScenarioStepper::new(&scenario, &world);
        for (index, raw) in scenario.steps.iter().enumerate() {
            let step = tokio::time::timeout(Duration::from_secs(5), stepper.next())
                .await
                .unwrap_or_else(|_| panic!("{} timed out at step {index}: {raw:?}", scenario.name))
                .unwrap()
                .unwrap();
            assert!(step.ok, "{} failed: {step:?}", scenario.name);
        }
    }

    #[tokio::test]
    async fn refuses_non_member() {
        scenario(include_str!(
            "../../../../fixtures/scenarios/relay/refuses-non-member.json"
        ))
        .await;
    }

    #[tokio::test]
    async fn hold_for_nobody() {
        scenario(include_str!(
            "../../../../fixtures/scenarios/relay/hold-for-nobody.json"
        ))
        .await;
    }

    #[tokio::test]
    async fn backup_needs_a_role() {
        scenario(include_str!(
            "../../../../fixtures/scenarios/relay/backup-needs-a-role.json"
        ))
        .await;
    }

    fn open_relay(relay: PeerRelayOptions, host: Arc<Host>) -> PeerCore {
        let network = LoopbackNetwork::default();
        let signer = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
        let key = signer.key().clone();
        let mut options = PeerOptions::new(
            SenderProfile {
                name: "relay".into(),
                bio: None,
                avatar: None,
                accent: None,
            },
            Arc::new(MemorySocialStore::new(key.clone()).unwrap()),
            Arc::new(network.transport_for(key)),
            signer,
            Arc::new(ManualClock::default()),
            Arc::new(SeqIds::new("test")),
        );
        options.resource_host = Some(host);
        options.relay = Some(relay);
        PeerCore::open(options).unwrap()
    }

    #[tokio::test]
    async fn turning_hold_off_keeps_previous_items_deliverable() {
        let sender = Ed25519Signer::from_seed(&[2; 32]);
        let target = Ed25519Signer::from_seed(&[3; 32]);
        let host = Arc::new(Host::default());
        let mut relay = PeerRelayOptions::new(Arc::new(MemoryRelayStore::default()));
        relay.hosted_apps = Some(vec!["garden".into()]);
        let peer = open_relay(relay.clone(), host.clone());
        let put = |payload: &str| RelayMessage::Put {
            v: 2,
            kind: "haruspex:mls".into(),
            target: target.key().canonical_text().unwrap(),
            payload: payload.into(),
            suite: Some("mls-1".into()),
            ttl_ms: None,
            slot: None,
            app: Some("garden".into()),
            proof: None,
            admission: None,
        };
        let Some(RelayMessage::Ack {
            id,
            result: RelayAckResult::Stored,
            ..
        }) = hold(&peer.inner, sender.key(), put("YQ")).await.unwrap()
        else {
            panic!("expected initial put to be stored");
        };

        host.0.store(true, Ordering::Relaxed);
        let get = || RelayMessage::Get {
            v: 2,
            by: RelayGetBy::Id {
                ids: vec![id.clone()],
            },
        };
        for host_wide in [false, true] {
            let reopened;
            let peer = if host_wide {
                host.0.store(false, Ordering::Relaxed);
                relay.policy.hold_for = RelayHoldFor::Nobody;
                reopened = open_relay(relay.clone(), host.clone());
                &reopened
            } else {
                &peer
            };
            assert!(matches!(
                hold(&peer.inner, sender.key(), put("Yg")).await.unwrap(),
                Some(RelayMessage::Ack {
                    v: 2,
                    result: RelayAckResult::Refused,
                    reason: Some(RelayAckReason::PolicyOff),
                    granted_ttl_ms: None,
                    ..
                })
            ));
            assert!(matches!(
                serve(&peer.inner, sender.key(), sender.key(), get()).await.unwrap(),
                Some(RelayMessage::Items { items, .. }) if items.is_empty()
            ));
            assert!(matches!(
                serve(&peer.inner, target.key(), target.key(), get()).await.unwrap(),
                Some(RelayMessage::Items { items, .. }) if items.len() == 1 && items[0].id == id
            ));
        }
    }

    /// a signed friend statement from `signer` to `to`, put for app garden.
    fn friend_put(
        signer: &Ed25519Signer,
        to: &PeerKey,
        mut message: serde_json::Value,
    ) -> RelayMessage {
        message["fromNodeId"] = signer.key().canonical_text().unwrap().into();
        let crate::protocol::FriendzMessage::Core(mut core) =
            serde_json::from_value(message).unwrap()
        else {
            panic!("expected a core message");
        };
        let now = crate::peer::Clock::now(&ManualClock::default());
        let binding = crate::peer::sign_fixture_message(signer, to, &mut core, now)
            .unwrap()
            .unwrap();
        let signature = core.friend_signature().unwrap();
        let payload = super::super::friend_payload(&binding, signature, None, &[]).unwrap();
        RelayMessage::Put {
            v: 2,
            kind: super::super::friend_kind(&binding).into(),
            target: to.canonical_text().unwrap(),
            payload: crate::identity::signing::base64url_encode(&payload),
            suite: None,
            ttl_ms: None,
            slot: None,
            app: Some("garden".into()),
            proof: None,
            admission: None,
        }
    }

    fn granted(ack: Option<RelayMessage>) -> Result<Option<u64>, Option<RelayAckReason>> {
        match ack {
            Some(RelayMessage::Ack {
                result: RelayAckResult::Stored,
                granted_ttl_ms,
                ..
            }) => Ok(granted_ttl_ms),
            Some(RelayMessage::Ack { reason, .. }) => Err(reason),
            other => panic!("expected an ack, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn friend_statements_are_held_30_days_for_a_member_and_7_for_anyone_else() {
        let day = 24 * 60 * 60 * 1000;
        let requester = Ed25519Signer::from_seed(&[2; 32]);
        let target = Ed25519Signer::from_seed(&[3; 32]);
        let request = serde_json::json!({
            "v": 1, "type": "friend-request", "fromUsername": "nancy", "requestId": "req-1",
            "sentAt": 1_700_000_000_000_i64, "expiresAt": 1_700_000_000_000_i64 + 60 * day,
        });
        for (members, expected) in [
            (
                vec![requester.key().clone(), target.key().clone()],
                30 * day,
            ),
            (vec![requester.key().clone()], 7 * day),
        ] {
            let mut relay = PeerRelayOptions::new(Arc::new(MemoryRelayStore::default()));
            relay.hosted_apps = Some(vec!["garden".into()]);
            let peer = open_relay(relay, Arc::new(Host(AtomicBool::new(false), Some(members))));
            let put = friend_put(&requester, target.key(), request.clone());
            let ack = hold(&peer.inner, requester.key(), put).await.unwrap();
            assert_eq!(granted(ack), Ok(Some(expected as u64)));
        }
    }

    #[tokio::test]
    async fn an_answer_from_a_device_without_a_role_is_held_only_for_a_member_requester() {
        let requester = Ed25519Signer::from_seed(&[2; 32]);
        let resolver = Ed25519Signer::from_seed(&[3; 32]);
        let outcome = serde_json::json!({
            "v": 1, "type": "friend-accept", "fromUsername": "sluggo", "requestId": "req-1",
            "resolvedAt": 1_700_000_000_000_i64, "requestDeadline": 1_700_600_000_000_i64,
        });
        for (members, expected) in [(vec![requester.key().clone()], true), (vec![], false)] {
            let mut relay = PeerRelayOptions::new(Arc::new(MemoryRelayStore::default()));
            relay.hosted_apps = Some(vec!["garden".into()]);
            let peer = open_relay(relay, Arc::new(Host(AtomicBool::new(false), Some(members))));
            let put = friend_put(&resolver, requester.key(), outcome.clone());
            let ack = granted(hold(&peer.inner, resolver.key(), put).await.unwrap());
            if expected {
                assert!(ack.is_ok(), "{ack:?}");
            } else {
                assert_eq!(ack, Err(Some(RelayAckReason::NotAMember)));
            }
        }
    }

    #[tokio::test]
    async fn relay_info_hides_invite_only_apps_without_removing_holding_eligibility() {
        let mut relay = PeerRelayOptions::new(Arc::new(MemoryRelayStore::default()));
        relay.hosted_apps = Some(vec!["garden".into(), "books".into()]);
        let peer = open_relay(relay, Arc::new(Host::default()));
        let inbox = peer.inner.inbox();
        let mut garden = AppEntry::new("garden", "garden", 1);
        garden.visibility = Some(AppVisibility::InviteOnly);
        inbox.register_app(&garden).await.unwrap();
        inbox
            .register_app(&AppEntry::new("books", "books", 1))
            .await
            .unwrap();
        let asker = Ed25519Signer::from_seed(&[2; 32]);
        for (visibility, expected) in [
            (AppVisibility::Public, vec!["books"]),
            (AppVisibility::InviteOnly, vec![]),
        ] {
            peer.apps()
                .update(
                    "books".into(),
                    AppPatch {
                        visibility: Some(visibility),
                        ..AppPatch::default()
                    },
                )
                .await
                .unwrap();
            let Some(RelayMessage::Limits {
                apps: RelayApps::Only(apps),
                asker_class,
                kinds,
                ..
            }) = serve(
                &peer.inner,
                asker.key(),
                asker.key(),
                RelayMessage::Info { v: 2 },
            )
            .await
            .unwrap()
            else {
                panic!("expected relay limits");
            };
            assert_eq!(apps, expected);
            assert_eq!(asker_class.as_deref(), Some("member"));
            assert!(kinds["haruspex:mls"].allowed);
        }
    }
}
