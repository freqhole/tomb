//! heartbeat freshness for the peer core, using its injected clock and social store.
//! it depends on peer ports and social decisions, not transport or storage adapters;
//! remove it with the core's presence dispatch and snapshot projection.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use crate::{
    identity::PeerKey,
    protocol::{CoreMessage, FriendzMessage},
    social::{accept_presence, may_receive_presence, PresenceAudience, Reachability, UnixMillis},
};

use super::{timers::Timer, Cancel, Context, PeerError, State};

#[cfg(test)]
mod tests;

const HEARTBEAT_INTERVAL_MS: i64 = 30_000;
const STALE_AFTER_MS: i64 = 90_000;

#[derive(Default)]
pub(super) struct Presence {
    tick: Option<Cancel>,
    sending: HashSet<PeerKey>,
    devices: HashMap<PeerKey, HashMap<PeerKey, (u64, Cancel)>>,
    generation: u64,
    #[cfg(feature = "test-utils")]
    pub(super) transitions: Vec<(PeerKey, bool)>,
}

impl Presence {
    pub(super) fn online(&self) -> HashSet<PeerKey> {
        self.devices.keys().cloned().collect()
    }

    pub(super) fn prune(&mut self, peer: &PeerKey, active: &[PeerKey]) {
        if let Some(devices) = self.devices.get_mut(peer) {
            devices.retain(|key, (_, stale)| {
                let keep = active.contains(key);
                if !keep {
                    stale.cancel();
                }
                keep
            });
            if devices.is_empty() {
                self.devices.remove(peer);
                #[cfg(feature = "test-utils")]
                self.transitions.push((peer.clone(), false));
            }
        }
    }

    pub(super) fn forget(&mut self, peer: &PeerKey, device: &PeerKey, generation: u64) {
        let Some(devices) = self.devices.get_mut(peer) else {
            return;
        };
        if devices
            .get(device)
            .is_some_and(|(current, _)| *current == generation)
        {
            devices.remove(device);
        }
        if devices.is_empty() {
            self.devices.remove(peer);
            #[cfg(feature = "test-utils")]
            self.transitions.push((peer.clone(), false));
        }
    }
}

impl Drop for Presence {
    fn drop(&mut self) {
        if let Some(tick) = self.tick.take() {
            tick.cancel();
        }
        for (_, cancel) in self.devices.values().flat_map(HashMap::values) {
            cancel.cancel();
        }
    }
}

impl Context {
    pub(super) fn start_presence(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        self.tasks.lock().unwrap().spawn_on(
            async move {
                let Some(ctx) = weak.upgrade() else { return };
                let result = async {
                    ctx.ensure_hydrated().await?;
                    let mut state = ctx.state.lock().await;
                    ctx.beat_all(&mut state).await
                }
                .await;
                if let Err(error) = result {
                    ctx.finding("presence_start_failed", error);
                }
            },
            &self.runtime,
        );
    }

    fn sharing(state: &State) -> bool {
        state.audience != PresenceAudience::Nobody
            && !matches!(state.reachability, Reachability::Nobody)
    }

    fn presence_at(&self, offset: i64) -> Result<UnixMillis, PeerError> {
        UnixMillis::new(self.options.clock.now().get().saturating_add(offset))
            .map_err(PeerError::Invalid)
    }

    pub(super) fn ensure_presence_tick(
        self: &Arc<Self>,
        state: &mut State,
    ) -> Result<(), PeerError> {
        if state.presence.tick.is_none() && Self::sharing(state) {
            state.presence.tick = Some(self.schedule(
                self.presence_at(HEARTBEAT_INTERVAL_MS)?,
                Timer::PresenceTick,
            ));
        }
        Ok(())
    }

    pub(super) async fn presence_tick(
        self: &Arc<Self>,
        state: &mut State,
    ) -> Result<(), PeerError> {
        state.presence.tick = None;
        self.beat_all(state).await
    }

    async fn send_heartbeat(&self, peer: &PeerKey) -> Result<(), PeerError> {
        let message = FriendzMessage::Core(CoreMessage::Heartbeat {
            v: 1,
            node_id: self
                .key()
                .canonical_text()
                .map_err(|_| PeerError::Invalid("invalid local key"))?,
            username: self.options.identity.name.clone(),
            app_payload: None,
        });
        self.send(peer, serde_json::to_value(message)?).await
    }

    fn queue_heartbeat(self: &Arc<Self>, state: &mut State, peer: PeerKey) {
        if !state.presence.sending.insert(peer.clone()) {
            return;
        }
        let weak = Arc::downgrade(self);
        self.tasks.lock().unwrap().spawn_on(
            async move {
                let Some(ctx) = weak.upgrade() else { return };
                let result = async {
                    {
                        let state = ctx.state.lock().await;
                        if !Self::sharing(&state) {
                            return Ok(());
                        }
                        let snapshot = ctx.read(ctx.scope([&peer])).await?;
                        let edge = snapshot.edges.iter().find(|edge| {
                            edge.peer_key.as_ref() == Some(&peer) && edge.deleted_at.is_none()
                        });
                        if !may_receive_presence(state.audience, edge) {
                            return Ok(());
                        }
                    }
                    ctx.send_heartbeat(&peer).await
                }
                .await;
                if let Err(error) = result {
                    ctx.finding("presence_send_failed", error);
                }
                ctx.state.lock().await.presence.sending.remove(&peer);
            },
            &self.runtime,
        );
    }

    pub(super) async fn beat_all(self: &Arc<Self>, state: &mut State) -> Result<(), PeerError> {
        if !Self::sharing(state) {
            return Ok(());
        }
        let snapshot = self.read(self.scope(state.known.iter())).await?;
        let mut recipients = 0;
        for edge in &snapshot.edges {
            let Some(peer) = &edge.peer_key else { continue };
            if peer != self.key() && may_receive_presence(state.audience, Some(edge)) {
                recipients += 1;
                self.queue_heartbeat(state, peer.clone());
            }
        }
        if recipients > 0 {
            self.ensure_presence_tick(state)?;
        }
        Ok(())
    }

    pub(super) async fn beat_to(
        self: &Arc<Self>,
        state: &mut State,
        peer: &PeerKey,
    ) -> Result<(), PeerError> {
        if !Self::sharing(state) {
            return Ok(());
        }
        let snapshot = self.read(self.scope([peer])).await?;
        let edge = snapshot
            .edges
            .iter()
            .find(|edge| edge.peer_key.as_ref() == Some(peer) && edge.deleted_at.is_none());
        if may_receive_presence(state.audience, edge) {
            self.ensure_presence_tick(state)?;
            self.queue_heartbeat(state, peer.clone());
        }
        Ok(())
    }

    pub(super) async fn receive_presence(
        self: &Arc<Self>,
        peer: &PeerKey,
        device: &PeerKey,
    ) -> Result<bool, PeerError> {
        let mut state = self.state.lock().await;
        let snapshot = self.read(self.scope([peer])).await?;
        let edge = snapshot
            .edges
            .iter()
            .find(|edge| edge.peer_key.as_ref() == Some(peer) && edge.deleted_at.is_none());
        if !accept_presence(edge, Some(peer)) {
            return Ok(false);
        }
        let was_offline = !state.presence.devices.contains_key(peer);
        let generation = state
            .presence
            .generation
            .checked_add(1)
            .ok_or(PeerError::Invalid("presence generation exhausted"))?;
        state.presence.generation = generation;
        let cancel = self.schedule(
            self.presence_at(STALE_AFTER_MS)?,
            Timer::PresenceStale(peer.clone(), device.clone(), generation),
        );
        if let Some((_, previous)) = state
            .presence
            .devices
            .entry(peer.clone())
            .or_default()
            .insert(device.clone(), (generation, cancel))
        {
            previous.cancel();
        }
        if was_offline {
            #[cfg(feature = "test-utils")]
            state.presence.transitions.push((peer.clone(), true));
            self.fire(Timer::OutboxReachable(Some(peer.clone()), None));
            self.ask_mutuals(Some(peer));
            if let Err(error) = self.beat_to(&mut state, peer).await {
                self.finding("presence_send_failed", error);
            }
        }
        self.ensure_presence_tick(&mut state)?;
        if let Err(error) = self
            .social()
            .record_last_seen(peer, &self.scope([peer]), self.options.clock.now())
            .await
        {
            self.finding("last_seen_failed", error);
        }
        Ok(was_offline)
    }
}
