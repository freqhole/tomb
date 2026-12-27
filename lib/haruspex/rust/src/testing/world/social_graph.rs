use std::sync::Arc;

use crate::{
    identity::Ed25519Signer,
    inbox::{InboxAction, InboxItemDelivery, InboxSummary, SocialInboxStore},
    peer::{
        bootstrap::{BootstrapError, BootstrapMaterial},
        core::seed_support::{
            receive_local, seed_groups, write_ignored_identity, SeedGroupMembership,
            SeedGroupMembershipStatus, SeedGroupRecord, PEER_CORE_APP,
        },
        Clock,
    },
    protocol::GroupCard,
    social::{
        calculate_friend_request_deadline, DeltaOperation, FriendOutcome,
        FriendRequestOutcomeEvent, IncomingFriendRequest, RelayEvent, RequestId, RequestSource,
        SenderProfile, SocialRecord, SocialRuntime, SocialServiceImpl, SocialStore, UnixMillis,
    },
};

use super::{
    cast::{cast_group_id, cast_group_invite_id, cast_secret, validate_cast_groups, CastSeed},
    chat,
    social::{
        cast_introduction, cast_peer, cast_scope, ids, receive_seed_event, seed_peer_index,
        NoSeedTraffic,
    },
};

pub(crate) async fn seed_social(
    seed: &CastSeed,
    social: Arc<dyn SocialStore>,
    material: &BootstrapMaterial,
    local_profile: &SenderProfile,
    clock: &Arc<dyn Clock>,
) -> Result<(), BootstrapError> {
    let store = social.as_ref();
    if seed
        .world
        .friends
        .iter()
        .any(|friend| !crate::social::valid_tag_list(&friend.tags))
    {
        return Err(BootstrapError::failed("invalid cast friend tags"));
    }
    validate_cast_groups(&seed.world)?;
    let local_person = &seed.world.people[&seed.name];
    let local_peer = material.identity.clone();
    let millis_per_day = 86_400_000;
    let now = UnixMillis::new(clock.now().get() / millis_per_day * millis_per_day)
        .map_err(BootstrapError::failed)?;
    let runtime = SocialRuntime::new(store, crate::social::Caller::new(PEER_CORE_APP))
        .with_decisions(SocialServiceImpl::default().with_local_profile(local_profile.clone()))
        .with_executor(&NoSeedTraffic);
    let mut known = Vec::new();

    for friendship in &seed.world.friends {
        if friendship.from != seed.name && friendship.to != seed.name {
            continue;
        }
        let from = &seed.world.people[&friendship.from];
        let to = &seed.world.people[&friendship.to];
        let local_is_sender = friendship.from == seed.name;
        let remote_person = if local_is_sender { to } else { from };
        let remote_peer = cast_peer(remote_person);
        let remote_signer = Ed25519Signer::from_seed(&cast_secret(&remote_person.seed));
        let request_id = RequestId::new(format!("seed:{}:{}", friendship.from, friendship.to))
            .map_err(BootstrapError::failed)?;
        let event_key = format!("seed:{}:{}", friendship.from, friendship.to);
        let scope = cast_scope(local_peer.clone(), remote_peer.clone());
        known.push(remote_peer.clone());

        if local_is_sender {
            let sent = runtime
                .send_friend_request(
                    &crate::social::SendFriendRequestEvent {
                        to: remote_peer.clone(),
                        introduction: cast_introduction(local_person),
                    },
                    &scope,
                    now,
                    &ids(&event_key, "send_friend_request", &remote_peer, &request_id)?,
                )
                .await
                .map_err(BootstrapError::failed)?;
            if !matches!(
                sent.outcome,
                crate::social::SendFriendRequestOutcome::Sent { .. }
            ) {
                return Err(BootstrapError::failed(
                    "cast friendship request was not sent",
                ));
            }
            let deadline = sent
                .result
                .decision
                .delta
                .operations
                .iter()
                .find_map(|operation| match operation {
                    DeltaOperation::Upsert {
                        record: SocialRecord::OutboundRequest(request),
                    } => request.body.expires_at,
                    _ => None,
                })
                .ok_or_else(|| BootstrapError::failed("cast request has no deadline"))?;
            receive_seed_event(
                &runtime,
                &local_peer,
                &remote_signer,
                &scope,
                RelayEvent::Outcome(FriendRequestOutcomeEvent {
                    request_id: request_id.clone(),
                    from: remote_peer.clone(),
                    resolved_by: remote_peer.clone(),
                    outcome: FriendOutcome::Accepted,
                    resolved_at: now,
                    request_deadline: Some(deadline),
                    profile: Some(crate::social::FriendOutcomeProfile {
                        name: remote_person.name.clone(),
                        bio: Some(remote_person.bio.clone()),
                        accent: Some(remote_person.accent),
                    }),
                }),
                now,
                &ids(
                    &event_key,
                    "friend_request_outcome",
                    &cast_peer(remote_person),
                    &request_id,
                )?,
            )
            .await?;
        } else {
            let expires_at = calculate_friend_request_deadline(
                now,
                Some(now),
                None,
                None,
                i64::from(crate::social::SocialPolicy::default().relay.ttl_days),
            )
            .map_err(BootstrapError::failed)?;
            receive_seed_event(
                &runtime,
                &local_peer,
                &remote_signer,
                &scope,
                RelayEvent::Request(IncomingFriendRequest {
                    request_id: request_id.clone(),
                    from: remote_peer.clone(),
                    introduction: cast_introduction(from),
                    sent_at: Some(now),
                    expires_at: Some(expires_at),
                    relayed_by: None,
                    source: RequestSource::Direct,
                }),
                now,
                &ids(
                    &event_key,
                    "incoming_friend_request",
                    &remote_peer,
                    &request_id,
                )?,
            )
            .await?;
            runtime
                .resolve_request(
                    &scope,
                    &remote_peer,
                    &request_id,
                    FriendOutcome::Accepted,
                    now,
                    &ids(&event_key, "resolve_request", &remote_peer, &request_id)?,
                )
                .await
                .map_err(BootstrapError::failed)?;
        }
        for tag in &friendship.tags {
            runtime
                .add_tag(&remote_peer, tag, &scope, now)
                .await
                .map_err(BootstrapError::failed)?;
        }
    }

    for request in &seed.world.requests {
        if request.from != seed.name && request.to != seed.name {
            continue;
        }
        let from = &seed.world.people[&request.from];
        let to = &seed.world.people[&request.to];
        let local_is_sender = request.from == seed.name;
        let remote_person = if local_is_sender { to } else { from };
        let remote_peer = cast_peer(remote_person);
        let remote_signer = Ed25519Signer::from_seed(&cast_secret(&remote_person.seed));
        let request_id = RequestId::new(format!("seed:{}:{}", request.from, request.to))
            .map_err(BootstrapError::failed)?;
        let event_key = format!("seed:{}:{}", request.from, request.to);
        let scope = cast_scope(local_peer.clone(), remote_peer.clone());
        known.push(remote_peer.clone());

        if local_is_sender {
            runtime
                .send_friend_request(
                    &crate::social::SendFriendRequestEvent {
                        to: remote_peer.clone(),
                        introduction: cast_introduction(local_person),
                    },
                    &scope,
                    now,
                    &ids(&event_key, "send_friend_request", &remote_peer, &request_id)?,
                )
                .await
                .map_err(BootstrapError::failed)?;
        } else {
            let expires_at = calculate_friend_request_deadline(
                now,
                Some(now),
                None,
                None,
                i64::from(crate::social::SocialPolicy::default().relay.ttl_days),
            )
            .map_err(BootstrapError::failed)?;
            receive_seed_event(
                &runtime,
                &local_peer,
                &remote_signer,
                &scope,
                RelayEvent::Request(IncomingFriendRequest {
                    request_id: request_id.clone(),
                    from: remote_peer.clone(),
                    introduction: cast_introduction(from),
                    sent_at: Some(now),
                    expires_at: Some(expires_at),
                    relayed_by: None,
                    source: RequestSource::Direct,
                }),
                now,
                &ids(
                    &event_key,
                    "incoming_friend_request",
                    &remote_peer,
                    &request_id,
                )?,
            )
            .await?;
        }
    }

    let mut tx = store.begin().await.map_err(BootstrapError::failed)?;
    let device = Ed25519Signer::from_seed(&material.key);
    for row in seed
        .world
        .ignored
        .iter()
        .filter(|row| row.owner == seed.name)
    {
        if let Err(error) = write_ignored_identity(
            tx.as_mut(),
            &cast_peer(&seed.world.people[&row.requester]),
            device.key(),
            clock.now(),
        )
        .await
        {
            tx.rollback().await;
            return Err(BootstrapError::failed(error));
        }
    }
    tx.commit().await.map_err(BootstrapError::failed)?;
    seed_peer_index(store, &local_peer, &known, now).await?;
    let groups = seed
        .world
        .groups
        .iter()
        .filter(|group| {
            group.owner == seed.name
                || group.members.contains(&seed.name)
                || group.pending_invitees.contains(&seed.name)
        })
        .map(|group| -> Result<_, BootstrapError> {
            let group_id = cast_group_id(&group.name);
            let membership = if group.members.contains(&seed.name) {
                Some(SeedGroupMembership {
                    invite_id: cast_group_invite_id(&group_id, &seed.name),
                    status: SeedGroupMembershipStatus::Member,
                })
            } else if group.pending_invitees.contains(&seed.name) {
                Some(SeedGroupMembership {
                    invite_id: cast_group_invite_id(&group_id, &seed.name),
                    status: SeedGroupMembershipStatus::Pending,
                })
            } else {
                None
            };
            Ok(SeedGroupRecord {
                group_id: group_id.clone(),
                card: GroupCard {
                    created_at: Some(
                        UnixMillis::new(group.created_at).map_err(BootstrapError::failed)?,
                    ),
                    ..GroupCard::new(
                        group.name.clone(),
                        Some(group.description.clone()),
                        Some(group.accent),
                    )
                },
                owner: cast_peer(&seed.world.people[&group.owner]),
                members: group
                    .members
                    .iter()
                    .map(|name| cast_peer(&seed.world.people[name]))
                    .collect(),
                pending: group
                    .pending_invitees
                    .iter()
                    .map(|name| {
                        (
                            cast_group_invite_id(&group_id, name),
                            cast_peer(&seed.world.people[name]),
                        )
                    })
                    .collect(),
                membership,
                updated_at: UnixMillis::new(group.created_at).map_err(BootstrapError::failed)?,
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    seed_groups(store, &local_peer, &groups)
        .await
        .map_err(BootstrapError::failed)?;
    chat::seed_chats(seed, store, &material.key, now).await?;
    let inbox = SocialInboxStore::for_peer(social);
    for share in seed
        .world
        .shares
        .iter()
        .filter(|share| share.to == seed.name)
    {
        let item = InboxItemDelivery {
            source_item_id: share.id.clone(),
            kind: "share".into(),
            app: share.app.clone(),
            from: cast_peer(&seed.world.people[&share.from]),
            to: vec![local_peer.clone()],
            summary: InboxSummary::new(&share.title),
            offer: None,
            open: vec![share.payload_ref.clone()],
            actions: vec![InboxAction::Open, InboxAction::Dismiss],
            expires_at: now.get() + 30 * 86_400_000,
            ext: Default::default(),
            extra: Default::default(),
        };
        receive_local(&item, now.get(), &inbox, &local_peer)
            .await
            .map_err(|error| {
                BootstrapError::failed(format!("could not seed share {}: {error:?}", share.id))
            })?;
    }
    Ok(())
}
