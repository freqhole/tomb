//! decisions for commands the local user gives: send a request, block, unblock, remove, and
//! pruning. all but send are claimless: they are idempotent by the stored state itself.

use crate::friend::{FriendDirection, FriendStatus};
use crate::identity::PeerKey;
use crate::record::{Envelope, Enveloped};

use super::super::core::decide_shared::{
    claim_ref, claimed, claimless, invalid, next_rev, send_effect,
};
use super::super::core::decision::{record_id_lookup_key, request_id_lookup_key};
use super::super::friend::edge::{live_edge, remove_edge, upsert_edge};
use super::super::{
    calculate_friend_request_deadline, Decision, DecisionIds, DeltaOperation,
    EffectiveSocialPolicy, FriendRequestStatus, Introduction, OutboundRequestBody, PartyRef,
    RecordId, SocialError, SocialRecord, SocialRecordKind, SocialSnapshot, UnixMillis,
};
use super::wire::friend_request_body;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SendFriendRequestEvent {
    pub to: PeerKey,
    pub introduction: Introduction,
}

/// creates an outbound request and the send effect that delivers it. the request id comes from
/// the host, so replaying the same ids replays the same claim. refusals are claimed `drop_*`
/// decisions with no records and no effects.
pub(in crate::social) fn send_friend_request(
    snapshot: &SocialSnapshot,
    event: &SendFriendRequestEvent,
    policy: &EffectiveSocialPolicy,
    now: UnixMillis,
    ids: &DecisionIds,
) -> Result<Decision, SocialError> {
    ids.validate()
        .map_err(|reason| invalid("decision_ids", reason))?;
    let request_key = request_id_lookup_key(&ids.event_key);
    let request_id = ids
        .values
        .get(&request_key)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| {
            invalid(
                "decision_ids.values",
                format!("missing request id: {request_key}"),
            )
        })?;
    let claim = claim_ref(ids, "send_friend_request", &event.to, request_id)?;
    let drop = |reason: &str| Ok(claimed(&claim, now, reason, policy, Vec::new(), Vec::new()));

    if event.to == snapshot.local_peer {
        return drop("drop_self");
    }
    match live_edge(snapshot, &event.to).map(|edge| edge.status) {
        Some(FriendStatus::Blocked) => return drop("drop_blocked"),
        Some(FriendStatus::Accepted | FriendStatus::Allowed) => return drop("drop_already_friend"),
        _ => {}
    }
    let live = snapshot.outbound_requests.iter().any(|request| {
        request.body.to.key == event.to
            && request.body.status == FriendRequestStatus::Pending
            && request.envelope.deleted_at.is_none()
            && request.body.expires_at.is_none_or(|expiry| expiry > now)
    });
    if live {
        return drop("drop_duplicate_pending");
    }

    let expires_at = calculate_friend_request_deadline(
        now,
        Some(now),
        None,
        None,
        i64::from(policy.relay.ttl_days),
    )
    .map_err(|error| invalid("outbound request expiry", error.to_string()))?;
    let mut outbound = Enveloped::new(
        Envelope::new(request_id.as_str(), now.get())
            .map_err(|reason| invalid("outbound request envelope", reason))?,
        OutboundRequestBody::new(
            PartyRef::new(event.to.clone(), None),
            now,
            Some(expires_at),
            FriendRequestStatus::Pending,
        ),
    )
    .map_err(|reason| invalid("outbound request", reason))?;
    if let Some(message) = &event.introduction.message {
        outbound.extra.insert(
            super::wire::REQUEST_INTRODUCTION_KEY,
            serde_json::json!(message),
        );
    }
    let message = friend_request_body(
        &snapshot.local_peer,
        &event.introduction,
        request_id,
        now.get(),
        expires_at.get(),
    )?;
    Ok(claimed(
        &claim,
        now,
        "sent",
        policy,
        vec![DeltaOperation::Upsert {
            record: SocialRecord::OutboundRequest(outbound),
        }],
        vec![send_effect(&claim, 0, &event.to, message)?],
    ))
}

/// blocking sets the edge to blocked, creating one if needed, and settles the peer's requests
/// locally: nothing is sent to the blocked peer.
pub(in crate::social) fn block_peer(
    snapshot: &SocialSnapshot,
    peer: &PeerKey,
    now: UnixMillis,
    ids: &DecisionIds,
) -> Result<Decision, SocialError> {
    if *peer == snapshot.local_peer {
        return Err(invalid("peer", "cannot block yourself"));
    }
    let peer_text = peer
        .canonical_text()
        .map_err(|_| invalid("peer", "invalid peer"))?;
    let new_id = ids
        .values
        .get(&record_id_lookup_key(
            &ids.event_key,
            "friend_edge",
            &peer_text,
        ))
        .cloned();
    let mut operations = upsert_edge(
        snapshot,
        peer,
        FriendStatus::Blocked,
        FriendDirection::Inbound,
        now,
        new_id,
        None,
    )?;
    operations.extend(settle_requests(snapshot, peer, now)?);
    Ok(claimless(operations))
}

/// a pending incoming request is declined (the peer gets no outcome) and a live outgoing
/// request is cancelled by soft deletion.
fn settle_requests(
    snapshot: &SocialSnapshot,
    peer: &PeerKey,
    now: UnixMillis,
) -> Result<Vec<DeltaOperation>, SocialError> {
    let mut operations = Vec::new();
    for request in &snapshot.pending_requests {
        if request.body.from.key != *peer
            || request.envelope.deleted_at.is_some()
            || request.body.status != FriendRequestStatus::Pending
        {
            continue;
        }
        let mut declined = request.clone();
        declined.envelope.rev = next_rev(declined.envelope.rev, "pending request revision")?;
        declined.envelope.updated_at = now.get();
        declined.body.status = FriendRequestStatus::Rejected;
        operations.push(DeltaOperation::Upsert {
            record: SocialRecord::PendingRequest(declined),
        });
    }
    operations.extend(cancel_outgoing(snapshot, peer, now)?);
    Ok(operations)
}

/// a live outgoing request is cancelled by soft deletion; a late answer to it is then dropped.
fn cancel_outgoing(
    snapshot: &SocialSnapshot,
    peer: &PeerKey,
    now: UnixMillis,
) -> Result<Vec<DeltaOperation>, SocialError> {
    let mut operations = Vec::new();
    for request in &snapshot.outbound_requests {
        if request.body.to.key != *peer
            || request.envelope.deleted_at.is_some()
            || request.body.status != FriendRequestStatus::Pending
        {
            continue;
        }
        operations.push(DeltaOperation::Tombstone {
            record_kind: SocialRecordKind::OutboundRequest,
            id: RecordId::new(request.envelope.id.as_str())
                .map_err(|reason| invalid("record id", reason))?,
            expected_rev: request.envelope.rev,
            deleted_at: now,
        });
    }
    Ok(operations)
}

/// unblocking soft-deletes a blocked edge so the peer may ask again; any other state is left as it is.
pub(in crate::social) fn unblock_peer(
    snapshot: &SocialSnapshot,
    peer: &PeerKey,
    now: UnixMillis,
) -> Result<Decision, SocialError> {
    if live_edge(snapshot, peer).map(|edge| edge.status) != Some(FriendStatus::Blocked) {
        return Ok(claimless(Vec::new()));
    }
    Ok(claimless(remove_edge(snapshot, peer, now)?))
}

/// removing a friend tombstones the edge and cancels a request still waiting for them; an incoming
/// request is left alone.
pub(in crate::social) fn remove_friend(
    snapshot: &SocialSnapshot,
    peer: &PeerKey,
    now: UnixMillis,
) -> Result<Decision, SocialError> {
    let mut operations = remove_edge(snapshot, peer, now)?;
    operations.extend(cancel_outgoing(snapshot, peer, now)?);
    Ok(claimless(operations))
}

/// tombstones every live request record past its deadline; records already removed are left alone.
pub(in crate::social) fn prune_expired(
    snapshot: &SocialSnapshot,
    now: UnixMillis,
) -> Result<Decision, SocialError> {
    let mut operations = Vec::new();
    let mut tombstone = |kind: SocialRecordKind, id: &str, rev: u64| -> Result<(), SocialError> {
        operations.push(DeltaOperation::Tombstone {
            record_kind: kind,
            id: RecordId::new(id).map_err(|reason| invalid("record id", reason))?,
            expected_rev: rev,
            deleted_at: now,
        });
        Ok(())
    };
    for request in &snapshot.pending_requests {
        if request.envelope.deleted_at.is_none()
            && request.body.status == FriendRequestStatus::Pending
            && request
                .body
                .expires_at
                .is_some_and(|deadline| deadline <= now)
        {
            tombstone(
                SocialRecordKind::PendingRequest,
                &request.envelope.id,
                request.envelope.rev,
            )?;
        }
    }
    for request in &snapshot.outbound_requests {
        if request.envelope.deleted_at.is_none()
            && request.body.status == FriendRequestStatus::Pending
            && request
                .body
                .expires_at
                .is_some_and(|deadline| deadline <= now)
        {
            tombstone(
                SocialRecordKind::OutboundRequest,
                &request.envelope.id,
                request.envelope.rev,
            )?;
        }
    }
    Ok(claimless(operations))
}
