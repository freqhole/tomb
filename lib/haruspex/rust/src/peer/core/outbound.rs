use std::{collections::BTreeMap, sync::Arc};

use async_trait::async_trait;
use serde::Deserialize;
use serde_json::Value;

use crate::{
    identity::PeerKey,
    protocol::{CoreMessage, FriendzMessage},
    social::{
        decision_ids_for, friend_outcome_body, friend_request_body, normalize_tag,
        record_id_lookup_key, DecisionIds, DeltaOperation, Effect, EffectExecutor, EffectReceipt,
        EffectReport, EffectStatus, FriendOutcome, FriendRequestStatus, Introduction,
        PresenceAudience, Reachability, RecordId, RequestId, SendFriendRequestEvent,
        SendFriendRequestOutcome, SocialDelta, SocialLimitName, SocialRecord, SocialRecordKind,
        SocialTransaction, REQUEST_INTRODUCTION_KEY,
    },
};

use super::{
    limits,
    outbox::{OutboxDelivery, OutboxDraft, OutboxHandler, OutboxItem, OUTBOX_UNREACHABLE},
    proof, Context, PeerCore, PeerError, State,
};

pub(super) const FRIEND_OUTBOX: &str = "friend-request";
pub(super) struct FriendOutbox;

enum SendDelivery {
    Direct,
    Relayed,
}

impl PeerCore {
    /// queues a request even when the initial dial fails; delivery failures appear in findings.
    pub async fn add_friend(&self, to: PeerKey, message: Option<String>) -> Result<(), PeerError> {
        let ctx = &self.inner;
        ctx.outbox_start().await?;
        let _changed = ctx.changed_on_return();
        ctx.ensure_hydrated().await?;
        let mut state = ctx.state.lock().await;
        ctx.friend_limit(&state, &to).await?;
        let ids = decision_ids_for(
            &ctx.options.ids.next("event"),
            "send_friend_request",
            &to,
            &ctx.options.ids.next("request"),
            None,
        )
        .map_err(PeerError::Invalid)?;
        let scope = ctx.scope([&to]);
        let owner = Arc::clone(ctx);
        let (sent, queued) = ctx
            .social()
            .stage_friend_request(
                &SendFriendRequestEvent {
                    to: to.clone(),
                    introduction: ctx.introduction(message),
                },
                &scope,
                ctx.options.clock.now(),
                &ids,
                move |tx, decision| {
                    Box::pin(async move {
                        let request = decision
                            .delta
                            .operations
                            .iter()
                            .find_map(|operation| match operation {
                                DeltaOperation::Upsert {
                                    record: SocialRecord::OutboundRequest(request),
                                } => Some(request),
                                _ => None,
                            })
                            .ok_or(PeerError::Invalid("missing outbound request"))?;
                        owner
                            .outbox_insert(
                                tx,
                                OutboxDraft {
                                    id: request.envelope.id.clone(),
                                    kind: FRIEND_OUTBOX.into(),
                                    target: request.body.to.key.clone(),
                                    payload_ref: request.envelope.id.clone(),
                                    expires_at: request.body.expires_at,
                                },
                            )
                            .await
                    })
                },
            )
            .await?;
        if let SendFriendRequestOutcome::Refused(reason) = sent.outcome {
            return Err(PeerError::Refused(reason));
        }
        ctx.remember(&mut state, to).await?;
        ctx.capture_local_change(&state).await;
        ctx.reconcile(&mut state).await?;
        drop(state);
        if let Some(item) = queued {
            let sent = ctx.outbox_committed(item).await?;
            if let Some(error) = sent
                .last_error
                .filter(|error| !matches!(error.as_str(), OUTBOX_UNREACHABLE | "awaiting_outcome"))
            {
                ctx.finding("send_failed", error);
            }
        }
        Ok(())
    }

    pub async fn accept_request(&self, from: &PeerKey, id: &RequestId) -> Result<(), PeerError> {
        self.resolve(from, id, Some(FriendOutcome::Accepted)).await
    }

    pub async fn decline_request(&self, from: &PeerKey, id: &RequestId) -> Result<(), PeerError> {
        self.resolve(from, id, Some(FriendOutcome::Rejected)).await
    }

    /// resolves a live request locally and silences further requests from its identity.
    pub async fn ignore_request(&self, from: &PeerKey, id: &RequestId) -> Result<(), PeerError> {
        self.resolve(from, id, None).await
    }

    async fn resolve(
        &self,
        from: &PeerKey,
        id: &RequestId,
        outcome: Option<FriendOutcome>,
    ) -> Result<(), PeerError> {
        let ctx = &self.inner;
        let _changed = ctx.changed_on_return();
        ctx.ensure_hydrated().await?;
        let mut state = ctx.state.lock().await;
        let accepted = outcome == Some(FriendOutcome::Accepted);
        if accepted {
            ctx.friend_limit(&state, from).await?;
        }
        let ids = decision_ids_for(
            &ctx.options.ids.next("event"),
            "resolve_request",
            from,
            id.as_str(),
            None,
        )
        .map_err(PeerError::Invalid)?;
        let scope = ctx.scope([from]);
        let now = ctx.options.clock.now();
        let Some(outcome) = outcome else {
            let requester = from.clone();
            let device = ctx.options.signer.key().clone();
            let marker = ctx
                .social()
                .ignore_friend_request(&scope, from, id, now, &ids, move |tx| {
                    Box::pin(async move {
                        super::devices::sync::write_ignored_identity(tx, &requester, &device, now)
                            .await
                            .map_err(super::retention::social_error)
                    })
                })
                .await?;
            ctx.capture_local_change(&state).await;
            ctx.queue_sync(marker.into_iter().collect());
            return ctx.reconcile(&mut state).await;
        };
        let (_, event) = ctx
            .social()
            .resolve_request(&scope, from, id, outcome, now, &ids)
            .await?;
        ctx.remember(&mut state, from.clone()).await?;
        if accepted {
            ctx.adopt_authority(from).await?;
        }
        ctx.capture_local_change(&state).await;
        let body = friend_outcome_body(
            ctx.key(),
            accepted,
            Some(&ctx.options.identity),
            id.as_str(),
            event.resolved_at.get(),
            event.request_deadline.map(|at| at.get()),
        )?;
        if let Err(error) = ctx.send(from, body).await {
            ctx.finding("outcome_unsent", error);
        }
        if accepted {
            #[cfg(feature = "seal")]
            super::sealed::start_sync(ctx, from);
            if let Err(error) = ctx.beat_to(&mut state, from).await {
                ctx.finding("presence_send_failed", error);
            }
        }
        ctx.reconcile(&mut state).await
    }

    pub async fn block(&self, peer: &PeerKey) -> Result<(), PeerError> {
        let ctx = &self.inner;
        let _changed = ctx.changed_on_return();
        ctx.ensure_hydrated().await?;
        let mut state = ctx.state.lock().await;
        let event_key = ctx.options.ids.next("event");
        let target = peer
            .canonical_text()
            .map_err(|_| PeerError::Invalid("invalid peer key"))?;
        let values = BTreeMap::from([(
            record_id_lookup_key(&event_key, "friend_edge", &target),
            ctx.options.ids.next("edge"),
        )]);
        let decision = ctx
            .social()
            .block_peer(
                peer,
                &ctx.scope([peer]),
                ctx.options.clock.now(),
                &DecisionIds { event_key, values },
            )
            .await?;
        for op in decision.delta.operations {
            if let DeltaOperation::Tombstone {
                record_kind: SocialRecordKind::OutboundRequest,
                id,
                ..
            } = op
            {
                ctx.outbox_cancel_matching(id.as_str(), FRIEND_OUTBOX, peer)
                    .await?;
            }
        }
        ctx.remember(&mut state, peer.clone()).await?;
        ctx.capture_local_change(&state).await;
        ctx.sweep_avatars(&mut state).await?;
        ctx.reconcile(&mut state).await
    }

    pub async fn unblock(&self, peer: &PeerKey) -> Result<(), PeerError> {
        let ctx = &self.inner;
        let _changed = ctx.changed_on_return();
        ctx.ensure_hydrated().await?;
        let state = ctx.state.lock().await;
        ctx.social()
            .unblock_peer(peer, &ctx.scope([peer]), ctx.options.clock.now())
            .await?;
        ctx.capture_local_change(&state).await;
        Ok(())
    }

    /// removes a friend through the social service's existing removal; a request still waiting for
    /// them is cancelled with its outbox item, so a late answer is dropped.
    pub async fn remove_friend(&self, peer: &PeerKey) -> Result<(), PeerError> {
        let ctx = &self.inner;
        let _changed = ctx.changed_on_return();
        ctx.ensure_hydrated().await?;
        let mut state = ctx.state.lock().await;
        let decision = ctx
            .social()
            .remove_friend(peer, &ctx.scope([peer]), ctx.options.clock.now())
            .await?;
        for op in decision.delta.operations {
            if let DeltaOperation::Tombstone {
                record_kind: SocialRecordKind::OutboundRequest,
                id,
                ..
            } = op
            {
                ctx.outbox_cancel_matching(id.as_str(), FRIEND_OUTBOX, peer)
                    .await?;
            }
        }
        ctx.capture_local_change(&state).await;
        ctx.sweep_avatars(&mut state).await?;
        ctx.reconcile(&mut state).await
    }

    pub async fn set_alias(&self, peer: &PeerKey, alias: Option<&str>) -> Result<(), PeerError> {
        let ctx = &self.inner;
        let _changed = ctx.changed_on_return();
        ctx.ensure_hydrated().await?;
        let state = ctx.state.lock().await;
        ctx.social()
            .set_alias(peer, alias, &ctx.scope([peer]), ctx.options.clock.now())
            .await?;
        ctx.capture_local_change(&state).await;
        Ok(())
    }

    pub async fn add_tag(&self, peer: &PeerKey, tag: &str) -> Result<(), PeerError> {
        let ctx = &self.inner;
        let _changed = ctx.changed_on_return();
        ctx.ensure_hydrated().await?;
        let state = ctx.state.lock().await;
        let social = ctx
            .read(ctx.scope(state.known.iter().chain([peer])))
            .await?;
        if let (Some(edge), Ok(tag)) = (limits::live_edge(&social, peer), normalize_tag(tag)) {
            if !edge.tags.contains(&tag) {
                ctx.check_limit(SocialLimitName::TagsPerFriend, edge.tags.len())?;
                if !social
                    .edges
                    .iter()
                    .any(|other| other.deleted_at.is_none() && other.tags.contains(&tag))
                {
                    ctx.check_limit(SocialLimitName::Tags, limits::tags(&social))?;
                }
            }
        }
        ctx.social()
            .add_tag(peer, tag, &ctx.scope([peer]), ctx.options.clock.now())
            .await?;
        ctx.capture_local_change(&state).await;
        Ok(())
    }

    pub async fn remove_tag(&self, peer: &PeerKey, tag: &str) -> Result<(), PeerError> {
        let ctx = &self.inner;
        let _changed = ctx.changed_on_return();
        ctx.ensure_hydrated().await?;
        let state = ctx.state.lock().await;
        ctx.social()
            .remove_tag(peer, tag, &ctx.scope([peer]), ctx.options.clock.now())
            .await?;
        ctx.capture_local_change(&state).await;
        Ok(())
    }

    pub async fn settings_get(&self) -> Result<super::settings::PeerSettings, PeerError> {
        let ctx = &self.inner;
        ctx.ensure_hydrated().await?;
        let state = ctx.state.lock().await;
        let social = ctx.read(ctx.scope(state.known.iter())).await?;
        let relay_use = super::settings::load(ctx.options.store.as_ref())
            .await?
            .relay_use;
        Ok(super::settings::snapshot(
            &state,
            &social,
            &ctx.options.setting_locks,
            relay_use,
        ))
    }

    pub async fn settings_update(
        &self,
        patch: super::settings::SettingsPatch,
    ) -> Result<(), PeerError> {
        let ctx = &self.inner;
        let _changed = ctx.changed_on_return();
        ctx.ensure_hydrated().await?;
        let locks = &ctx.options.setting_locks;
        for (setting, changed, allowed, reason) in [
            (
                super::settings::SettingName::Presence,
                patch.presence.is_some(),
                patch
                    .presence
                    .zip(locks.presence.as_ref().map(|lock| lock.value))
                    .is_none_or(|(value, locked)| value == locked),
                locks.presence.as_ref().map(|lock| lock.reason.as_str()),
            ),
            (
                super::settings::SettingName::Requests,
                patch.requests.is_some(),
                patch
                    .requests
                    .zip(locks.requests.as_ref().map(|lock| lock.value))
                    .is_none_or(|(value, locked)| value == locked),
                locks.requests.as_ref().map(|lock| lock.reason.as_str()),
            ),
            (
                super::settings::SettingName::Reachability,
                patch.reachability.is_some(),
                patch
                    .reachability
                    .zip(locks.reachability.as_ref().map(|lock| lock.value))
                    .is_none_or(|(value, locked)| value == locked),
                locks.reachability.as_ref().map(|lock| lock.reason.as_str()),
            ),
            (
                super::settings::SettingName::Knocks,
                patch.knocks.is_some(),
                patch
                    .knocks
                    .zip(locks.knocks.as_ref().map(|lock| lock.value))
                    .is_none_or(|(value, locked)| value == locked),
                locks.knocks.as_ref().map(|lock| lock.reason.as_str()),
            ),
        ] {
            if changed && !allowed {
                return Err(PeerError::SettingLocked {
                    setting,
                    reason: reason.unwrap_or_default().to_owned(),
                });
            }
        }

        let mut changes = Vec::new();
        if let Some(presence) = patch.presence {
            changes.push(super::settings::Change::Audience(presence));
        }
        if let Some(requests) = patch.requests {
            changes.push(super::settings::Change::Requests(requests));
        }
        if let Some(reachability) = patch.reachability {
            changes.push(super::settings::Change::Reachability(reachability));
        }
        if let Some(knocks) = patch.knocks {
            changes.push(super::settings::Change::Knocks(knocks));
        }
        if changes.is_empty() {
            return Ok(());
        }
        let mut state = ctx.state.lock().await;
        super::settings::save_changes(ctx, &changes, ctx.options.clock.now()).await?;
        if let Some(presence) = patch.presence {
            state.audience = presence;
        }
        if let Some(requests) = patch.requests {
            state.requests = Some(requests);
        }
        if let Some(knocks) = patch.knocks {
            state.knocks = knocks;
        }
        let reachability_changed = patch.reachability.is_some();
        if let Some(reachability) = patch.reachability {
            state.reachability = reachability;
        }
        ctx.capture_local_change(&state).await;
        if patch.presence.is_some() || reachability_changed {
            ctx.ensure_presence_tick(&mut state)?;
        }
        if reachability_changed {
            ctx.reconcile(&mut state).await?;
        }
        Ok(())
    }

    /// writes only the settings that are neither locked nor stored yet, so a first-run answer
    /// never replaces a later choice or an app lock.
    pub(crate) async fn settings_seed(
        &self,
        mut patch: super::settings::SettingsPatch,
    ) -> Result<(), PeerError> {
        let stored = super::settings::load(self.inner.options.store.as_ref()).await?;
        let locks = &self.inner.options.setting_locks;
        patch.presence = patch
            .presence
            .filter(|_| stored.audience.is_none() && locks.presence.is_none());
        patch.requests = patch
            .requests
            .filter(|_| stored.requests.is_none() && locks.requests.is_none());
        patch.reachability = patch
            .reachability
            .filter(|_| stored.reachability.is_none() && locks.reachability.is_none());
        patch.knocks = patch
            .knocks
            .filter(|_| stored.knocks.is_none() && locks.knocks.is_none());
        self.settings_update(patch).await
    }

    pub async fn set_reachability(&self, reachability: Reachability) -> Result<(), PeerError> {
        self.settings_update(super::settings::SettingsPatch {
            reachability: Some(reachability),
            ..Default::default()
        })
        .await
    }

    pub async fn set_presence_audience(&self, audience: PresenceAudience) -> Result<(), PeerError> {
        self.settings_update(super::settings::SettingsPatch {
            presence: Some(audience),
            ..Default::default()
        })
        .await
    }
}

#[async_trait]
impl OutboxHandler for FriendOutbox {
    fn retry_early_after_unreachable(&self) -> bool {
        false
    }

    async fn cancel(
        &self,
        ctx: &Context,
        tx: &mut dyn SocialTransaction,
        item: &OutboxItem,
    ) -> Result<(), PeerError> {
        let snapshot = tx.load(&ctx.scope([&item.target])).await?;
        if let Some(request) = snapshot.outbound_requests.iter().find(|request| {
            request.envelope.id == item.payload_ref
                && request.body.to.key == item.target
                && request.envelope.deleted_at.is_none()
                && request.body.status == FriendRequestStatus::Pending
        }) {
            tx.apply(SocialDelta {
                operations: vec![DeltaOperation::Tombstone {
                    record_kind: SocialRecordKind::OutboundRequest,
                    id: RecordId::new(&request.envelope.id).map_err(PeerError::Invalid)?,
                    expected_rev: request.envelope.rev,
                    deleted_at: ctx.options.clock.now(),
                }],
                ..Default::default()
            })
            .await?;
        }
        Ok(())
    }

    async fn send(&self, ctx: &Context, item: &OutboxItem) -> OutboxDelivery {
        use OutboxDelivery::*;
        let result = async {
            if item.attempts != 1 && ctx.state.lock().await.reachability == Reachability::Nobody {
                return Ok(Retry(OUTBOX_UNREACHABLE.into()));
            }
            let snapshot = ctx.read(ctx.scope([&item.target])).await?;
            let Some(request) = snapshot.outbound_requests.iter().find(|request| {
                request.envelope.id == item.payload_ref
                    && request.body.to.key == item.target
                    && request.envelope.deleted_at.is_none()
            }) else {
                return Ok(Cancelled);
            };
            if snapshot.edges.iter().any(|edge| {
                edge.deleted_at.is_none()
                    && edge.peer_key.as_ref() == Some(&item.target)
                    && edge.status == crate::friend::FriendStatus::Blocked
            }) {
                return Ok(Cancelled);
            }
            if request.body.status != FriendRequestStatus::Pending {
                return Ok(Accepted);
            }
            let intro = ctx.introduction(
                request
                    .extra
                    .get(REQUEST_INTRODUCTION_KEY)
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            );
            let body = friend_request_body(
                ctx.key(),
                &intro,
                &item.payload_ref,
                request.body.sent_at.get(),
                item.expires_at.get(),
            )?;
            Ok::<_, PeerError>(match ctx.send_delivery(&item.target, body).await {
                Ok(SendDelivery::Relayed) => Accepted,
                Ok(SendDelivery::Direct) => Retry("awaiting_outcome".into()),
                Err(error @ (PeerError::Dial(_) | PeerError::Io(_))) => {
                    if item.attempts == 1 {
                        ctx.finding("send_failed", error);
                    }
                    Retry(OUTBOX_UNREACHABLE.into())
                }
                Err(error) => Retry(error.to_string()),
            })
        }
        .await;
        result.unwrap_or_else(|error| Retry(error.to_string()))
    }
}

impl Context {
    /// a new friend past the friends limit is refused; a peer that already has a live friend edge
    /// is left to the engine.
    async fn friend_limit(&self, state: &State, peer: &PeerKey) -> Result<(), PeerError> {
        let social = self
            .read(self.scope(state.known.iter().chain([peer])))
            .await?;
        if limits::live_edge(&social, peer).is_some_and(limits::is_friend) {
            return Ok(());
        }
        Ok(self.check_limit(SocialLimitName::Friends, limits::friends(&social))?)
    }

    pub(super) fn introduction(&self, message: Option<String>) -> Introduction {
        let profile = &self.options.identity;
        Introduction {
            name: profile.name.clone(),
            bio: profile.bio.clone(),
            avatar: profile.avatar.clone(),
            accent: profile.accent,
            message,
            via: None,
            vouched_by: None,
        }
    }

    pub(super) async fn send(&self, to: &PeerKey, body: Value) -> Result<(), PeerError> {
        self.send_delivery(to, body).await.map(|_| ())
    }

    async fn send_delivery(&self, to: &PeerKey, body: Value) -> Result<SendDelivery, PeerError> {
        let FriendzMessage::Core(mut message) = serde_json::from_value(body)? else {
            return Err(PeerError::Invalid("send effect is not a core message"));
        };
        let history = self.own_device_history().await?;
        let binding = proof::sign_for(
            self.options.signer.as_ref(),
            self.key(),
            to,
            &mut message,
            self.options.clock.now(),
        )?;
        if binding.is_some() && !history.is_empty() {
            if history.len() <= crate::protocol::codec::MAX_FRIEND_AUTHORITY {
                match &mut message {
                    crate::protocol::CoreMessage::FriendRequest { authority, .. }
                    | crate::protocol::CoreMessage::FriendAccept { authority, .. }
                    | crate::protocol::CoreMessage::FriendReject { authority, .. } => {
                        *authority = Some(history);
                    }
                    _ => {}
                }
            } else {
                self.finding(
                    "friend_authority_too_large",
                    "device history is too large to attach",
                );
            }
        }
        let mut frame = None;
        let mut delivered = false;
        let mut error = PeerError::Invalid("identity has no active devices");
        for device in self.active_devices(to).await? {
            match self.dial_friend(&device, to).await {
                Ok(mut stream) => {
                    if self.versions.needs_observation(to) {
                        let hello = CoreMessage::Hello {
                            v: 1,
                            node_id: self
                                .key()
                                .canonical_text()
                                .map_err(|_| PeerError::Invalid("invalid local key"))?,
                            username: None,
                            avatar_blob_id: None,
                            capabilities: super::relay::local_capabilities(self),
                        };
                        let hello = super::frame::encode(&FriendzMessage::Core(hello))?;
                        let mut capabilities = None;
                        match stream.send(hello).await {
                            Ok(()) => loop {
                                match stream.next_frame().await {
                                    Ok(Some(reply)) => match super::frame::decode_wire(&reply) {
                                        Ok(super::frame::WireMessage::Core(reply)) => {
                                            if let CoreMessage::HelloOk {
                                                capabilities: remote,
                                                ..
                                            } = *reply
                                            {
                                                capabilities = Some(remote);
                                                break;
                                            }
                                        }
                                        Ok(_) => {}
                                        Err(failed) => return Err(failed.into()),
                                    },
                                    Ok(None) => break,
                                    Err(failed) => {
                                        error = failed.into();
                                        break;
                                    }
                                }
                            },
                            Err(failed) => error = failed.into(),
                        }
                        if let Some(capabilities) = capabilities {
                            self.observe_version(to, &capabilities);
                        } else {
                            stream.close();
                            stream = match self.dial_friend(&device, to).await {
                                Ok(stream) => stream,
                                Err(failed) => {
                                    error = failed.into();
                                    continue;
                                }
                            };
                        }
                    }
                    if frame.is_none() {
                        let mut direct = message.clone();
                        if let crate::protocol::CoreMessage::FriendRequest { apps, .. } =
                            &mut direct
                        {
                            let registry = self.registered_apps().await;
                            let ids = crate::social::claimed_apps(
                                registry
                                    .iter()
                                    .filter(|app| app.is_discoverable())
                                    .map(|app| app.app.as_str()),
                            );
                            *apps = (!ids.is_empty()).then(|| serde_json::json!(ids));
                        }
                        match super::frame::encode(&FriendzMessage::Core(direct)) {
                            Ok(encoded) => frame = Some(encoded),
                            Err(error) => {
                                stream.close();
                                return Err(error.into());
                            }
                        }
                    }
                    let sent = stream.send(frame.as_ref().unwrap().clone()).await;
                    stream.close();
                    match sent {
                        Ok(()) => delivered = true,
                        Err(failed) if self.options.devices.is_some() => error = failed.into(),
                        Err(failed) => return Err(failed.into()),
                    }
                }
                Err(failed) => error = failed.into(),
            }
        }
        if delivered {
            return Ok(SendDelivery::Direct);
        }
        if let (Some(binding), Some(signature)) =
            (binding, super::relay::remote_signature(&message))
        {
            let authority = super::relay::remote_authority(&message);
            if super::relay::hand_off(self, to, &binding, &signature, authority).await? {
                return Ok(SendDelivery::Relayed);
            }
        }
        Err(error)
    }
}

#[async_trait]
impl EffectExecutor for Context {
    async fn execute(&self, effects: &[Effect]) -> Vec<EffectReport> {
        #[derive(Deserialize)]
        struct Send {
            to: PeerKey,
            message: Value,
        }
        let mut reports = Vec::with_capacity(effects.len());
        for effect in effects {
            let sent = match serde_json::from_value::<Send>(effect.kind.clone()) {
                Ok(send) => self.send(&send.to, send.message).await,
                Err(error) => Err(error.into()),
            };
            let status = match sent {
                Ok(()) => EffectStatus::Completed,
                Err(error) => {
                    self.finding("send_failed", format!("{}: {error}", effect.id.as_str()));
                    EffectStatus::Failed
                }
            };
            reports.push(EffectReport::Executed(EffectReceipt {
                effect_id: effect.id.clone(),
                status,
            }));
        }
        reports
    }
}
