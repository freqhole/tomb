use std::collections::BTreeMap;

use async_trait::async_trait;
use serde::Deserialize;
use serde_json::Value;

use crate::{
    identity::PeerKey,
    protocol::FriendzMessage,
    social::{
        decision_ids_for, friend_outcome_body, record_id_lookup_key, statement_bytes, DecisionIds,
        Effect, EffectExecutor, EffectReceipt, EffectReport, EffectStatus, FriendOutcome,
        Introduction, PresenceAudience, Reachability, RelayOriginBinding, RequestId,
        SendFriendRequestEvent, SendFriendRequestOutcome,
    },
};

use super::{proof, Context, PeerCore, PeerError};

impl PeerCore {
    /// queues a request even when the initial dial fails; delivery failures appear in findings.
    pub async fn add_friend(&self, to: PeerKey, message: Option<String>) -> Result<(), PeerError> {
        let ctx = &self.inner;
        let _changed = ctx.changed_on_return();
        ctx.ensure_hydrated().await?;
        let mut state = ctx.state.lock().await;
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
        let ids = decision_ids_for(
            &ctx.options.ids.next("event"),
            "resolve_request",
            from,
            id.as_str(),
            None,
        )
        .map_err(PeerError::Invalid)?;
        let accepted = outcome == FriendOutcome::Accepted;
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
        ctx.reconcile(&mut state).await
    }

    pub async fn unblock(&self, peer: &PeerKey) -> Result<(), PeerError> {
        let ctx = &self.inner;
        let _changed = ctx.changed_on_return();
        ctx.ensure_hydrated().await?;
        let _state = ctx.state.lock().await;
        ctx.social()
            .unblock_peer(peer, &ctx.scope([peer]), ctx.options.clock.now())
            .await?;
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
        ctx.reconcile(&mut state).await
    }

    pub async fn set_alias(&self, peer: &PeerKey, alias: Option<&str>) -> Result<(), PeerError> {
        let ctx = &self.inner;
        let _changed = ctx.changed_on_return();
        ctx.ensure_hydrated().await?;
        let _state = ctx.state.lock().await;
        ctx.social()
            .set_alias(peer, alias, &ctx.scope([peer]), ctx.options.clock.now())
            .await?;
        Ok(())
    }

    pub async fn add_tag(&self, peer: &PeerKey, tag: &str) -> Result<(), PeerError> {
        let ctx = &self.inner;
        let _changed = ctx.changed_on_return();
        ctx.ensure_hydrated().await?;
        let _state = ctx.state.lock().await;
        ctx.social()
            .add_tag(peer, tag, &ctx.scope([peer]), ctx.options.clock.now())
            .await?;
        Ok(())
    }

    pub async fn remove_tag(&self, peer: &PeerKey, tag: &str) -> Result<(), PeerError> {
        let ctx = &self.inner;
        let _changed = ctx.changed_on_return();
        ctx.ensure_hydrated().await?;
        let _state = ctx.state.lock().await;
        ctx.social()
            .remove_tag(peer, tag, &ctx.scope([peer]), ctx.options.clock.now())
            .await?;
        Ok(())
    }

    pub async fn set_reachability(&self, reachability: Reachability) -> Result<(), PeerError> {
        let ctx = &self.inner;
        let _changed = ctx.changed_on_return();
        ctx.ensure_hydrated().await?;
        let mut state = ctx.state.lock().await;
        super::settings::save_change(
            ctx.options.store.as_ref(),
            super::settings::Change::Reachability(reachability),
            ctx.options.clock.now(),
        )
        .await?;
        state.reachability = reachability;
        ctx.ensure_presence_tick(&mut state)?;
        ctx.reconcile(&mut state).await
    }

    pub async fn set_presence_audience(&self, audience: PresenceAudience) -> Result<(), PeerError> {
        let ctx = &self.inner;
        let _changed = ctx.changed_on_return();
        ctx.ensure_hydrated().await?;
        let mut state = ctx.state.lock().await;
        super::settings::save_change(
            ctx.options.store.as_ref(),
            super::settings::Change::Audience(audience),
            ctx.options.clock.now(),
        )
        .await?;
        state.audience = audience;
        ctx.ensure_presence_tick(&mut state)?;
        Ok(())
    }
}

impl Context {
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
        let binding =
            if let Some(event) = proof::event(self.key(), &message, self.options.clock.now())? {
                let binding = RelayOriginBinding::new(self.key().clone(), to.clone(), event);
                let signature = self.options.signer.sign(&statement_bytes(&binding)?)?;
                message.set_friend_signature(signature);
                Some(binding)
            } else {
                None
            };
        let frame = super::frame::encode(&FriendzMessage::Core(message.clone()))?;
        let stream = match self.options.transport.dial(to).await {
            Ok(stream) => stream,
            Err(error @ crate::peer::DialError { .. }) => {
                if let Some(binding) = binding {
                    if let Some(signature) = super::relay::remote_signature(&message) {
                        let authority = super::relay::remote_authority(&message);
                        if super::relay::hand_off(self, to, &binding, &signature, authority).await?
                        {
                            return Ok(());
                        }
                    }
                }
                return Err(error.into());
            }
        };
        let sent = stream.send(frame).await;
        stream.close();
        Ok(sent?)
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
