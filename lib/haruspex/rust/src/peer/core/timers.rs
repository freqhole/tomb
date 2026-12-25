use std::{
    collections::{BTreeMap, HashMap},
    sync::Arc,
};

use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::{
    friend::FriendStatus,
    identity::PeerKey,
    social::{
        friend_request_body, FriendRequestStatus, ProfileStatus, UnixMillis,
        REQUEST_INTRODUCTION_KEY,
    },
};

use super::{profile::ProfilePatch, Cancel, Context, PeerError, State};

const FIRST_RETRY_MS: i64 = 30_000;
const MAX_RETRY_MS: i64 = 3_600_000;
const MIN_FLUSH_GAP_MS: i64 = 5_000;

#[derive(Default)]
pub(super) struct Timers {
    expiry: Option<(UnixMillis, Cancel)>,
    /// the `clearAt` of the own status the clock is armed for.
    status: Option<(i64, Cancel)>,
    retries: BTreeMap<String, Retry>,
    last_flush: HashMap<PeerKey, UnixMillis>,
}

struct Retry {
    to: PeerKey,
    body: Value,
    deadline: UnixMillis,
    backoff: i64,
    cancel: Cancel,
}

impl Drop for Retry {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

impl Drop for Timers {
    fn drop(&mut self) {
        if let Some((_, cancel)) = self.expiry.take() {
            cancel.cancel();
        }
        if let Some((_, cancel)) = self.status.take() {
            cancel.cancel();
        }
    }
}

pub(super) enum Timer {
    Expiry(UnixMillis),
    Retry(String, UnixMillis),
    PresenceTick,
    PresenceStale(PeerKey, PeerKey, u64),
    RelayWatch,
    DeviceActivity,
    StatusClear(i64),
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
        if !super::relay::relay_configured(self) {
            return;
        }
        self.schedule_relay_watch();
        let weak = Arc::downgrade(self);
        self.tasks.lock().unwrap().spawn_on(
            async move {
                let Some(ctx) = weak.upgrade() else { return };
                let _changed = ctx.changed_on_return();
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

    fn fire(self: &Arc<Self>, timer: Timer) {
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
                    ctx.changed();
                }
            },
            &self.runtime,
        );
    }

    fn arm_retry(self: &Arc<Self>, id: &str, backoff: i64) -> Result<Cancel, PeerError> {
        let hash = Sha256::digest(format!("{id}:{backoff}"));
        let delay = (backoff * (2560 - i64::from(hash[0])) + 1280) / 2560;
        let at = UnixMillis::new(self.options.clock.now().get().saturating_add(delay))
            .map_err(PeerError::Invalid)?;
        Ok(self.schedule(at, Timer::Retry(id.to_owned(), at)))
    }

    async fn run_timer(self: &Arc<Self>, timer: Timer) -> Result<(), PeerError> {
        self.ensure_hydrated().await?;
        if matches!(&timer, Timer::DeviceActivity) {
            return self.activity_tick().await;
        }
        if matches!(&timer, Timer::RelayWatch) {
            self.relay_watch.lock().unwrap().take();
            let known = self.state.lock().await.known.clone();
            super::relay::refresh(self, &known).await?;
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
            Timer::Retry(id, due) => {
                if self.relay_held.lock().unwrap().contains(&id) {
                    state.timers.retries.remove(&id);
                    return Ok(());
                }
                if matches!(state.reachability, crate::social::Reachability::Nobody) {
                    state.timers.retries.remove(&id);
                    return Ok(());
                }
                let Some(retry) = state.timers.retries.get_mut(&id) else {
                    return Ok(());
                };
                if due >= retry.deadline
                    || (self.options.clock.now() >= retry.deadline
                        && retry.backoff != FIRST_RETRY_MS)
                {
                    state.timers.retries.remove(&id);
                    return Ok(());
                }
                let sent = self.send(&retry.to, retry.body.clone()).await;
                if self.options.clock.now() >= retry.deadline {
                    state.timers.retries.remove(&id);
                } else {
                    retry.backoff = (retry.backoff * 2).min(MAX_RETRY_MS);
                    retry.cancel = self.arm_retry(&id, retry.backoff)?;
                }
                match sent {
                    Err(PeerError::Dial(_)) => Ok(()),
                    result => result,
                }
            }
            Timer::RelayWatch | Timer::DeviceActivity | Timer::StatusClear(_) => {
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
            .map(|record| (&record.envelope, record.body.expires_at))
            .chain(
                snapshot
                    .outbound_requests
                    .iter()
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
        let live: BTreeMap<_, _> = snapshot
            .outbound_requests
            .iter()
            .filter_map(|record| {
                let to = &record.body.to.key;
                let blocked = snapshot.edges.iter().any(|edge| {
                    edge.deleted_at.is_none()
                        && edge.peer_key.as_ref() == Some(to)
                        && edge.status == FriendStatus::Blocked
                });
                let deadline = record.body.expires_at?;
                (!matches!(state.reachability, crate::social::Reachability::Nobody)
                    && !blocked
                    && !self
                        .relay_held
                        .lock()
                        .unwrap()
                        .contains(&record.envelope.id)
                    && record.envelope.deleted_at.is_none()
                    && record.body.status == FriendRequestStatus::Pending
                    && deadline > now)
                    .then_some((&record.envelope.id, (record, deadline)))
            })
            .collect();
        state.timers.retries.retain(|id, _| live.contains_key(id));
        self.relay_held.lock().unwrap().retain(|id| {
            snapshot.outbound_requests.iter().any(|record| {
                record.envelope.id == *id
                    && record.envelope.deleted_at.is_none()
                    && record.body.status == FriendRequestStatus::Pending
            })
        });
        for (id, (record, deadline)) in live {
            if state.timers.retries.contains_key(id) {
                continue;
            }
            let intro = self.introduction(
                record
                    .extra
                    .get(REQUEST_INTRODUCTION_KEY)
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            );
            state.timers.retries.insert(
                id.clone(),
                Retry {
                    to: record.body.to.key.clone(),
                    deadline,
                    backoff: FIRST_RETRY_MS,
                    body: friend_request_body(
                        self.key(),
                        &intro,
                        id,
                        record.body.sent_at.get(),
                        deadline.get(),
                    )?,
                    cancel: self.arm_retry(id, FIRST_RETRY_MS)?,
                },
            );
        }
        if next != state.timers.expiry.as_ref().map(|(at, _)| *at) {
            if let Some((_, cancel)) = state.timers.expiry.take() {
                cancel.cancel();
            }
            state.timers.expiry = next.map(|at| (at, self.schedule(at, Timer::Expiry(at))));
        }
        Ok(())
    }

    pub(super) async fn flush(&self, state: &mut State, peer: &PeerKey) -> Result<(), PeerError> {
        let now = self.options.clock.now();
        if state
            .timers
            .last_flush
            .get(peer)
            .is_some_and(|last| now.get() - last.get() < MIN_FLUSH_GAP_MS)
        {
            return Ok(());
        }
        for retry in state
            .timers
            .retries
            .values()
            .filter(|retry| &retry.to == peer && now < retry.deadline)
        {
            state.timers.last_flush.insert(peer.clone(), now);
            self.send(peer, retry.body.clone()).await?;
        }
        Ok(())
    }
}
