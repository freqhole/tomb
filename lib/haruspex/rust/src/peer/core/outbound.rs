use std::collections::BTreeMap;

use async_trait::async_trait;
use serde::Deserialize;
use serde_json::Value;

use crate::{
    identity::PeerKey,
    protocol::FriendzMessage,
    social::{
        decision_ids_for, friend_outcome_body, normalize_tag, record_id_lookup_key, DecisionIds,
        Effect, EffectExecutor, EffectReceipt, EffectReport, EffectStatus, FriendOutcome,
        Introduction, PresenceAudience, Reachability, RequestId, SendFriendRequestEvent,
        SendFriendRequestOutcome, SocialLimitName,
    },
};

use super::{limits, proof, Context, PeerCore, PeerError, State};

impl PeerCore {
    /// queues a request even when the initial dial fails; delivery failures appear in findings.
    pub async fn add_friend(&self, to: PeerKey, message: Option<String>) -> Result<(), PeerError> {
        let ctx = &self.inner;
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
        let sent = ctx
            .social()
            .send_friend_request(
                &SendFriendRequestEvent {
                    to: to.clone(),
                    introduction: ctx.introduction(message),
                },
                &scope,
                ctx.options.clock.now(),
                &ids,
            )
            .await?;
        if let SendFriendRequestOutcome::Refused(reason) = sent.outcome {
            return Err(PeerError::Refused(reason));
        }
        ctx.remember(&mut state, to).await?;
        ctx.capture_local_change(&state).await;
        ctx.reconcile(&mut state).await
    }

    pub async fn accept_request(&self, from: &PeerKey, id: &RequestId) -> Result<(), PeerError> {
        self.resolve(from, id, FriendOutcome::Accepted).await
    }

    pub async fn decline_request(&self, from: &PeerKey, id: &RequestId) -> Result<(), PeerError> {
        self.resolve(from, id, FriendOutcome::Rejected).await
    }

    async fn resolve(
        &self,
        from: &PeerKey,
        id: &RequestId,
        outcome: FriendOutcome,
    ) -> Result<(), PeerError> {
        let ctx = &self.inner;
        let _changed = ctx.changed_on_return();
        ctx.ensure_hydrated().await?;
        let mut state = ctx.state.lock().await;
        let accepted = outcome == FriendOutcome::Accepted;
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
        let (_, event) = ctx
            .social()
            .resolve_request(
                &ctx.scope([from]),
                from,
                id,
                outcome,
                ctx.options.clock.now(),
                &ids,
            )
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
        ctx.social()
            .block_peer(
                peer,
                &ctx.scope([peer]),
                ctx.options.clock.now(),
                &DecisionIds { event_key, values },
            )
            .await?;
        ctx.remember(&mut state, peer.clone()).await?;
        ctx.capture_local_change(&state).await;
        ctx.sweep_avatars(&state).await?;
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

    /// removes a friend through the social service's existing removal.
    pub async fn remove_friend(&self, peer: &PeerKey) -> Result<(), PeerError> {
        let ctx = &self.inner;
        let _changed = ctx.changed_on_return();
        ctx.ensure_hydrated().await?;
        let mut state = ctx.state.lock().await;
        ctx.social()
            .remove_friend(peer, &ctx.scope([peer]), ctx.options.clock.now())
            .await?;
        ctx.capture_local_change(&state).await;
        ctx.sweep_avatars(&state).await?;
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
                let limits = &ctx.options.limits;
                limits.check(SocialLimitName::TagsPerFriend, edge.tags.len())?;
                if !social
                    .edges
                    .iter()
                    .any(|other| other.deleted_at.is_none() && other.tags.contains(&tag))
                {
                    limits.check(SocialLimitName::Tags, limits::tags(&social))?;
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
        Ok(super::settings::snapshot(
            &state,
            &social,
            &ctx.options.setting_locks,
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
        if changes.is_empty() {
            return Ok(());
        }
        super::settings::save_changes(ctx, &changes, ctx.options.clock.now()).await?;
        let mut state = ctx.state.lock().await;
        if let Some(presence) = patch.presence {
            state.audience = presence;
        }
        if let Some(requests) = patch.requests {
            state.requests = Some(requests);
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
        Ok(self
            .options
            .limits
            .check(SocialLimitName::Friends, limits::friends(&social))?)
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
        let frame = super::frame::encode(&FriendzMessage::Core(message.clone()))?;
        let mut delivered = false;
        let mut error = PeerError::Invalid("identity has no active devices");
        for device in self.active_devices(to).await? {
            match self.options.transport.dial(&device).await {
                Ok(stream) => {
                    let sent = stream.send(frame.clone()).await;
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
            return Ok(());
        }
        if let (Some(binding), Some(signature)) =
            (binding, super::relay::remote_signature(&message))
        {
            let authority = super::relay::remote_authority(&message);
            if super::relay::hand_off(self, to, &binding, &signature, authority).await? {
                return Ok(());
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
