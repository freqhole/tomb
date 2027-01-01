use std::sync::Arc;

use crate::{
    identity::PeerKey,
    social::{FriendRequestStatus, ProfileStatus, UnixMillis},
};

use super::{profile::ProfilePatch, Cancel, Context, OutboxItem, PeerError, State};

#[derive(Default)]
pub(super) struct Timers {
    expiry: Option<(UnixMillis, Cancel)>,
    pub(super) retention: Option<Cancel>,
    /// the `clearAt` of the own status the clock is armed for.
    status: Option<(i64, Cancel)>,
}

impl Drop for Timers {
    fn drop(&mut self) {
        if let Some((_, cancel)) = self.expiry.take() {
            cancel.cancel();
        }
        if let Some((_, cancel)) = self.status.take() {
            cancel.cancel();
        }
        if let Some(cancel) = self.retention.take() {
            cancel.cancel();
        }
    }
}

pub(super) enum Timer {
    Expiry(UnixMillis),
    ChatBacklog(UnixMillis),
    OutboxStart,
    OutboxRestore(Vec<OutboxItem>),
    OutboxDue(UnixMillis),
    OutboxReachable(Option<PeerKey>, Option<String>),
    AppAccessReachable(Option<PeerKey>),
    PresenceTick,
    PresenceStale(PeerKey, PeerKey, u64),
    RelayWatch,
    RelayAppRefresh(PeerKey),
    RelayAppBind(String, PeerKey),
    DeviceActivity,
    StatusClear(i64),
    RequestRetention,
    KnockRefresh(PeerKey),
}

impl Context {
    /// clears an own status already past its `clearAt` once the peer starts.
    pub(super) fn start_status(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        self.tasks.lock().unwrap().spawn_on(
            async move {
                let Some(ctx) = weak.upgrade() else { return };
                let armed = async {
                    ctx.ensure_hydrated().await?;
                    let mut state = ctx.state.lock().await;
                    let own = ctx.own_record().await?;
                    ctx.arm_status(&mut state, own.status.as_ref());
                    Ok::<_, PeerError>(())
                };
                if let Err(error) = armed.await {
                    ctx.finding("timer_failed", error);
                }
            },
            &self.runtime,
        );
    }

    /// arms the clear of the own status at its `clearAt`, or clears it now when that has passed.
    pub(super) fn arm_status(&self, state: &mut State, status: Option<&ProfileStatus>) {
        let at = status.and_then(|status| status.clear_at);
        if state.timers.status.as_ref().map(|(armed, _)| *armed) == at {
            return;
        }
        if let Some((_, cancel)) = state.timers.status.take() {
            cancel.cancel();
        }
        let (Some(at), Some(ctx)) = (at, self.weak.upgrade()) else {
            return;
        };
        let cancel = match UnixMillis::new(at) {
            Ok(due) if at > self.options.clock.now().get() => {
                ctx.schedule(due, Timer::StatusClear(at))
            }
            _ => {
                ctx.fire(Timer::StatusClear(at));
                Cancel::new(|| {})
            }
        };
        state.timers.status = Some((at, cancel));
    }
    pub(super) fn start_relay_watch(self: &Arc<Self>) {
        self.schedule_relay_watch();
        let weak = Arc::downgrade(self);
        self.tasks.lock().unwrap().spawn_on(
            async move {
                let Some(ctx) = weak.upgrade() else { return };
                if let Err(error) = ctx.ensure_hydrated().await {
                    ctx.finding("timer_failed", error);
                    return;
                }
                let known = ctx.state.lock().await.known.clone();
                if let Err(error) = super::relay::refresh(&ctx, &known).await {
                    ctx.finding("timer_failed", error);
                }
            },
            &self.runtime,
        );
    }

    fn schedule_relay_watch(self: &Arc<Self>) {
        let at = UnixMillis::new(
            self.options
                .clock
                .now()
                .get()
                .saturating_add(super::relay::watch_delay())
                .min(crate::social::MAX_UNIX_MILLIS),
        )
        .expect("watch time is clamped to the safe range");
        let cancel = self.schedule(at, Timer::RelayWatch);
        *self.relay_watch.lock().unwrap() = Some(cancel);
    }

    pub(super) fn schedule(self: &Arc<Self>, at: UnixMillis, timer: Timer) -> Cancel {
        let weak = Arc::downgrade(self);
        self.options.clock.schedule(
            at,
            Box::new(move || {
                if let Some(ctx) = weak.upgrade() {
                    ctx.fire(timer);
                }
            }),
        )
    }

    pub(super) fn fire(self: &Arc<Self>, timer: Timer) {
        if self.network_stopped.is_cancelled() {
            return;
        }
        let notifies_changes = matches!(
            timer,
            Timer::OutboxStart
                | Timer::OutboxRestore(_)
                | Timer::OutboxReachable(_, _)
                | Timer::OutboxDue(_)
                | Timer::AppAccessReachable(_)
        );
        let weak = Arc::downgrade(self);
        let mut tasks = self.tasks.lock().unwrap();
        while let Some(result) = tasks.try_join_next() {
            if let Err(error) = result {
                self.finding("timer_failed", error);
            }
        }
        tasks.spawn_on(
            async move {
                if let Some(ctx) = weak.upgrade() {
                    if let Err(error) = Box::pin(ctx.run_timer(timer)).await {
                        ctx.finding("timer_failed", error);
                    }
                    if !notifies_changes {
                        ctx.changed();
                    }
                }
            },
            &self.runtime,
        );
    }

    async fn run_timer(self: &Arc<Self>, timer: Timer) -> Result<(), PeerError> {
        self.ensure_hydrated().await?;
        match timer {
            Timer::OutboxStart => {
                {
                    let mut state = self.state.lock().await;
                    self.reconcile(&mut state).await?;
                }
                return self.outbox_start().await;
            }
            Timer::OutboxRestore(items) => {
                return self.outbox_sweep_items(items, true, false).await
            }
            Timer::ChatBacklog(at) => return super::chat::expire(self, at).await,
            Timer::OutboxDue(at) => return self.outbox_sweep(Some(at), None, None).await,
            Timer::KnockRefresh(peer) => return self.refresh_knocks(&peer).await,
            Timer::RelayAppRefresh(peer) => {
                return super::relay::refresh_apps_for_relay(self, &peer).await
            }
            Timer::RelayAppBind(app, relay) => {
                return super::relay::refresh_app_provider(self, &app, &relay).await
            }
            Timer::OutboxReachable(target, kind) => {
                return self.outbox_sweep(None, target, kind).await
            }
            Timer::AppAccessReachable(target) => {
                #[cfg(feature = "backup")]
                if let Err(error) = self.reconcile_waiting_people(target.as_ref()).await {
                    self.finding("restore_people_check_failed", error);
                }
                return self.recheck_joined_apps(target.as_ref()).await;
            }
            _ => {}
        }
        if matches!(&timer, Timer::DeviceActivity) {
            return self.activity_tick().await;
        }
        if matches!(&timer, Timer::RelayWatch) {
            self.relay_watch.lock().unwrap().take();
            let known = self.state.lock().await.known.clone();
            super::relay::refresh(self, &known).await?;
            #[cfg(feature = "seal")]
            if let Err(error) = super::sealed::tick(self).await {
                self.finding("timer_failed", error);
            }
            self.schedule_relay_watch();
            return Ok(());
        }
        if let Timer::StatusClear(at) = timer {
            // a status set again since the timer was armed has its own clear.
            if self
                .own_record()
                .await?
                .status
                .and_then(|status| status.clear_at)
                == Some(at)
            {
                self.update_profile(ProfilePatch {
                    status: Some(None),
                    ..ProfilePatch::default()
                })
                .await?;
            }
            return Ok(());
        }
        let mut state = self.state.lock().await;
        match timer {
            Timer::RequestRetention => {
                self.start_retention(&mut state).await;
                Ok(())
            }
            Timer::PresenceTick => self.presence_tick(&mut state).await,
            Timer::PresenceStale(peer, device, generation) => {
                state.presence.forget(&peer, &device, generation);
                Ok(())
            }
            Timer::Expiry(at)
                if state
                    .timers
                    .expiry
                    .as_ref()
                    .is_some_and(|(next, _)| *next == at) =>
            {
                state.timers.expiry = None;
                self.reconcile(&mut state).await
            }
            Timer::Expiry(_) => Ok(()),
            Timer::RelayWatch
            | Timer::ChatBacklog(_)
            | Timer::DeviceActivity
            | Timer::StatusClear(_)
            | Timer::OutboxStart
            | Timer::OutboxRestore(_)
            | Timer::OutboxDue(_)
            | Timer::KnockRefresh(_)
            | Timer::RelayAppRefresh(_)
            | Timer::RelayAppBind(_, _)
            | Timer::AppAccessReachable(_)
            | Timer::OutboxReachable(_, _) => {
                unreachable!("background watches are handled before taking peer state")
            }
        }
    }

    pub(super) async fn reconcile(self: &Arc<Self>, state: &mut State) -> Result<(), PeerError> {
        let now = self.options.clock.now();
        let snapshot = self.read(self.scope(state.known.iter())).await?;
        let mut due = false;
        let next = snapshot
            .pending_requests
            .iter()
            .filter(|record| record.body.status == FriendRequestStatus::Pending)
            .map(|record| (&record.envelope, record.body.expires_at))
            .chain(
                snapshot
                    .outbound_requests
                    .iter()
                    .filter(|record| record.body.status == FriendRequestStatus::Pending)
                    .map(|record| (&record.envelope, record.body.expires_at)),
            )
            .filter_map(|(envelope, at)| at.filter(|_| envelope.deleted_at.is_none()))
            .filter(|at| {
                due |= *at <= now;
                *at > now
            })
            .min();
        if due {
            self.social()
                .prune_expired(&self.scope(state.known.iter()), now)
                .await?;
        }
        if next != state.timers.expiry.as_ref().map(|(at, _)| *at) {
            if let Some((_, cancel)) = state.timers.expiry.take() {
                cancel.cancel();
            }
            state.timers.expiry = next.map(|at| (at, self.schedule(at, Timer::Expiry(at))));
        }
        Ok(())
    }
}
