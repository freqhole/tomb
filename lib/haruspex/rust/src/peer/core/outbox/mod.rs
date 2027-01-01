//! local, durable dispatch over the peer's social store and injected clock.

#[cfg(test)]
mod tests;

use std::{
    collections::{BTreeMap, HashMap},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering::Relaxed},
        Arc, Mutex,
    },
};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use tokio::sync::{oneshot, Mutex as AsyncMutex, Notify};
use zod_gen_derive::ZodSchema;

use crate::{
    identity::PeerKey,
    record::RecordLimits,
    social::{
        OpaqueSocialRecord, RecordId, SocialError, SocialLimitName, SocialStoreError,
        SocialTransaction, UnixMillis,
    },
};

use super::{
    limits::{is_friend, live_edge},
    timers::Timer,
    Cancel, Context, PeerCore, PeerError,
};

const STORAGE: &str = "peer_outbox";
const DAY: i64 = 86_400_000;
const MINUTE: i64 = 60_000;
const MAX_WRITE_ATTEMPTS: usize = 16;

/// `every` ms between attempts while the last attempt was less than `until` ms after the first.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RetryPhase {
    pub every: i64,
    pub until: i64,
}

/// when an outbox item is tried again: the `steps` delays in order, then each phase in turn,
/// then every `then` ms until the item expires. a relay hub retries held friend
/// statements on the same schedule.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RetrySchedule {
    pub steps: Vec<i64>,
    pub phases: Vec<RetryPhase>,
    pub then: i64,
}

impl Default for RetrySchedule {
    /// 30 s, 1, 2, 5 and 10 min, then every 15 min for the first day, then hourly.
    fn default() -> Self {
        Self {
            steps: vec![30_000, MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE],
            phases: vec![RetryPhase {
                every: 15 * MINUTE,
                until: DAY,
            }],
            then: 60 * MINUTE,
        }
    }
}

impl RetrySchedule {
    pub fn valid(&self) -> bool {
        self.then > 0
            && self.steps.iter().all(|delay| *delay > 0)
            && self.phases.iter().all(|phase| phase.every > 0)
    }

    /// the wait after scheduled attempt `index` (0 for the first), made `age` ms after the first.
    pub fn delay(&self, index: u64, age: i64) -> i64 {
        if let Some(delay) = usize::try_from(index)
            .ok()
            .and_then(|index| self.steps.get(index))
        {
            return *delay;
        }
        self.phases
            .iter()
            .find(|phase| age < phase.until)
            .map_or(self.then, |phase| phase.every)
    }

    /// how many attempts fit in `range` ms when each runs on time; closed form, no loop per attempt.
    pub fn attempts(&self, range: i64) -> u64 {
        let mut offset = 0_i64;
        let mut count = 1_u64;
        for delay in &self.steps {
            offset = offset.saturating_add(*delay);
            count += u64::from(offset < range);
        }
        for phase in &self.phases {
            // attempts at offset + k * every while the one before ran before `until` and this one
            // runs before `range`.
            let by_phase = phase
                .until
                .saturating_sub(offset)
                .max(0)
                .saturating_add(phase.every - 1)
                / phase.every;
            let by_range = (range - offset - 1).max(0) / phase.every;
            let runs = by_phase.min(by_range);
            count += runs as u64;
            offset = offset.saturating_add(runs.saturating_mul(phase.every));
        }
        count + ((range - offset - 1).max(0) / self.then) as u64
    }
}
pub(super) const OUTBOX_UNREACHABLE: &str = "unreachable";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
pub enum OutboxStatus {
    #[serde(rename = "pending")]
    Pending,
    #[serde(rename = "waiting")]
    Waiting,
    #[serde(rename = "delivered")]
    Delivered,
    #[serde(rename = "failed")]
    Failed,
    #[serde(rename = "cancelled")]
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
pub struct OutboxItem {
    pub id: String,
    pub kind: String,
    pub target: PeerKey,
    #[serde(rename = "payloadRef")]
    pub payload_ref: String,
    #[serde(rename = "firstSentAt")]
    pub first_sent_at: UnixMillis,
    pub attempts: u64,
    #[serde(rename = "maxAttempts")]
    pub max_attempts: u64,
    #[serde(rename = "nextAttemptAt")]
    pub next_attempt_at: Option<UnixMillis>,
    #[serde(rename = "lastError", skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(rename = "expiresAt")]
    pub expires_at: UnixMillis,
    pub status: OutboxStatus,
}

impl OutboxItem {
    fn active(&self) -> bool {
        matches!(self.status, OutboxStatus::Pending | OutboxStatus::Waiting)
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxDraft {
    pub id: String,
    pub kind: String,
    pub target: PeerKey,
    pub payload_ref: String,
    pub expires_at: Option<UnixMillis>,
}

#[derive(Debug, Default, Deserialize, Serialize)]
pub struct OutboxFilter {
    pub kind: Option<String>,
    pub status: Option<OutboxStatus>,
    pub target: Option<PeerKey>,
    pub limit: Option<i64>,
    pub after: Option<String>,
}

#[derive(Debug, Serialize, ZodSchema)]
pub struct OutboxPage {
    pub items: Vec<OutboxItem>,
    pub next: Option<String>,
}

#[derive(Debug, Default, Clone, Copy, Serialize, PartialEq, Eq)]
pub struct OutboxCounts {
    pub pending: usize,
    pub failed: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct OutboxChanged {
    #[serde(rename = "type")]
    pub event_type: &'static str,
    pub item: OutboxItem,
}

#[derive(Debug, Clone, Serialize)]
pub struct OutboxFailure {
    pub kind: &'static str,
    pub item: OutboxItem,
    pub action: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OutboxDelivery {
    Accepted,
    Retry(String),
    Fail(String),
    Cancelled,
}

#[async_trait]
pub trait OutboxKind: Send + Sync {
    /// use the item id as the delivery's idempotency key; a crash can replay a send.
    async fn send(&self, item: &OutboxItem) -> OutboxDelivery;
    fn expires_after(&self) -> i64 {
        30 * DAY
    }
    /// this kind's own retry schedule; `None` uses the peer's `PeerOptions::retry`.
    fn schedule(&self) -> Option<RetrySchedule> {
        None
    }
    fn max_attempts(&self) -> Option<u64> {
        None
    }
    /// allow an untargeted sweep to retry an "unreachable" result before it is due.
    fn retry_early_after_unreachable(&self) -> bool {
        false
    }
}

#[async_trait]
pub(super) trait OutboxHandler: Send + Sync {
    async fn send(&self, ctx: &Context, item: &OutboxItem) -> OutboxDelivery;
    async fn cancel(
        &self,
        _ctx: &Context,
        _tx: &mut dyn SocialTransaction,
        _item: &OutboxItem,
    ) -> Result<(), PeerError> {
        Ok(())
    }
    fn policy(&self) -> Option<&dyn OutboxKind> {
        None
    }
    fn retry_early_after_unreachable(&self) -> bool {
        self.policy()
            .is_some_and(OutboxKind::retry_early_after_unreachable)
    }
}

struct AppKind(Arc<dyn OutboxKind>);

#[async_trait]
impl OutboxHandler for AppKind {
    async fn send(&self, _ctx: &Context, item: &OutboxItem) -> OutboxDelivery {
        self.0.send(item).await
    }

    fn policy(&self) -> Option<&dyn OutboxKind> {
        Some(self.0.as_ref())
    }
}

pub type OutboxFailureHook = Arc<dyn Fn(OutboxFailure) + Send + Sync>;
pub type OutboxChangeHook = Arc<dyn Fn(OutboxChanged) + Send + Sync>;

#[derive(Debug, Copy, Clone, thiserror::Error)]
pub enum OutboxError {
    #[error("no such outbox item")]
    NotFound,
    #[error("outbox item expired")]
    Expired,
    #[error("{0}")]
    Invalid(&'static str),
}

impl OutboxError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotFound => "not_found",
            Self::Expired => "expired",
            Self::Invalid(_) => "invalid",
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Stored {
    #[serde(flatten)]
    item: OutboxItem,
    automatic: u64,
}

struct Row {
    stored: Stored,
    key: RecordId,
    revision: u64,
    updated_at: i64,
}

impl Row {
    fn decode(row: OpaqueSocialRecord) -> Result<Self, PeerError> {
        let stored: Stored = serde_json::from_value(row.value)?;
        if row.v != 1 || row.id.as_str() != stored.item.id {
            return Err(OutboxError::Invalid("invalid persisted outbox item").into());
        }
        Ok(Self {
            stored,
            key: row.id,
            revision: row.revision,
            updated_at: row.updated_at,
        })
    }
}

#[derive(Default)]
pub(super) struct Outbox {
    kinds: Mutex<HashMap<String, Arc<dyn OutboxHandler>>>,
    writes: AsyncMutex<()>,
    flight: Mutex<HashMap<String, Arc<Notify>>>,
    timer: Mutex<Option<(UnixMillis, Cancel)>>,
    listeners: Arc<Mutex<BTreeMap<u64, OutboxChangeHook>>>,
    next_listener: AtomicU64,
    closed: AtomicBool,
    started: AtomicBool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Trigger {
    Scheduled,
    Reachable,
    Manual,
}

fn add_time(now: UnixMillis, delay: i64) -> UnixMillis {
    UnixMillis::new(
        now.get()
            .saturating_add(delay)
            .min(crate::social::MAX_UNIX_MILLIS),
    )
    .expect("positive, capped outbox time")
}

async fn list(tx: &mut dyn SocialTransaction) -> Result<Vec<Row>, PeerError> {
    tx.list_opaque(STORAGE, RecordLimits::default())
        .await?
        .into_iter()
        .map(Row::decode)
        .collect()
}

async fn load(tx: &mut dyn SocialTransaction, id: &str) -> Result<Option<Row>, PeerError> {
    let Ok(key) = RecordId::new(id) else {
        return Ok(None);
    };
    tx.load_opaque(STORAGE, &key, RecordLimits::default())
        .await?
        .map(Row::decode)
        .transpose()
}

async fn put(
    tx: &mut dyn SocialTransaction,
    key: &RecordId,
    before: Option<u64>,
    body: &Stored,
    now: UnixMillis,
) -> Result<(), PeerError> {
    let row = OpaqueSocialRecord::new(
        STORAGE.into(),
        key.clone(),
        before.map_or(0, |rev| rev + 1),
        now.get(),
        None,
        1,
        serde_json::to_value(body)?,
    )
    .map_err(OutboxError::Invalid)?;
    tx.compare_exchange_opaque(STORAGE, key, before, row, RecordLimits::default())
        .await?;
    Ok(())
}

impl Outbox {
    pub(super) fn with_kinds(
        kinds: impl IntoIterator<Item = (&'static str, Arc<dyn OutboxHandler>)>,
    ) -> Self {
        Self {
            kinds: Mutex::new(
                kinds
                    .into_iter()
                    .map(|(name, handler)| (name.into(), handler))
                    .collect(),
            ),
            ..Self::default()
        }
    }

    pub(super) fn close(&self) {
        self.closed.store(true, Relaxed);
        if let Some((_, cancel)) = self.timer.lock().unwrap().take() {
            cancel.cancel();
        }
        for stop in self.flight.lock().unwrap().values() {
            stop.notify_one();
        }
    }

    fn handler(&self, kind: &str) -> Option<Arc<dyn OutboxHandler>> {
        self.kinds.lock().unwrap().get(kind).cloned()
    }

    fn due(&self, item: &OutboxItem) -> UnixMillis {
        item.next_attempt_at
            .filter(|_| self.handler(&item.kind).is_some())
            .map_or(item.expires_at, |at| at.min(item.expires_at))
    }
}

pub struct PeerOutbox<'a>(&'a Arc<Context>);

impl PeerCore {
    pub fn outbox(&self) -> PeerOutbox<'_> {
        PeerOutbox(&self.inner)
    }

    pub fn register_outbox_kind(
        &self,
        name: &str,
        handler: Arc<dyn OutboxKind>,
    ) -> Result<(), PeerError> {
        if name.is_empty()
            || handler.expires_after() <= 0
            || handler.schedule().is_some_and(|schedule| !schedule.valid())
            || handler.max_attempts() == Some(0)
        {
            return Err(OutboxError::Invalid("invalid outbox kind or policy").into());
        }
        let mut kinds = self.inner.outbox.kinds.lock().unwrap();
        if kinds.contains_key(name) {
            return Err(OutboxError::Invalid("duplicate outbox kind").into());
        }
        kinds.insert(name.to_owned(), Arc::new(AppKind(handler)));
        let started = self.inner.outbox.started.load(Relaxed);
        drop(kinds);
        if started {
            self.inner
                .fire(Timer::OutboxReachable(None, Some(name.to_owned())));
        }
        Ok(())
    }

    /// signal a host-observed connection independently of the transport's stream callbacks.
    pub fn outbox_reachable(&self, target: Option<PeerKey>) {
        self.inner.fire(Timer::OutboxReachable(target, None));
    }
}

impl PeerOutbox<'_> {
    pub fn subscribe(&self, hook: OutboxChangeHook) -> Cancel {
        let id = self.0.outbox.next_listener.fetch_add(1, Relaxed);
        let listeners = &self.0.outbox.listeners;
        listeners.lock().unwrap().insert(id, hook);
        let listeners = Arc::downgrade(listeners);
        Cancel::new(move || {
            if let Some(listeners) = listeners.upgrade() {
                listeners.lock().unwrap().remove(&id);
            }
        })
    }

    /// list in ascending id order; pass `next` back as the exclusive `after` cursor.
    pub async fn list(&self, filter: OutboxFilter) -> Result<OutboxPage, PeerError> {
        let limit = filter.limit.unwrap_or(50).clamp(1, 100) as usize;
        let mut items: Vec<_> = self
            .0
            .outbox_rows()
            .await?
            .into_iter()
            .map(|row| row.stored.item)
            .filter(|item| {
                filter.kind.as_ref().is_none_or(|kind| kind == &item.kind)
                    && filter.status.is_none_or(|status| status == item.status)
                    && filter
                        .target
                        .as_ref()
                        .is_none_or(|target| target == &item.target)
                    && filter.after.as_ref().is_none_or(|after| after < &item.id)
            })
            .collect();
        items.sort_unstable_by(|a, b| a.id.cmp(&b.id));
        let next = (items.len() > limit).then(|| items[limit - 1].id.clone());
        items.truncate(limit);
        Ok(OutboxPage { items, next })
    }

    pub async fn enqueue(&self, draft: OutboxDraft) -> Result<OutboxItem, PeerError> {
        self.0.outbox_start().await?;
        if self
            .0
            .outbox
            .handler(&draft.kind)
            .is_some_and(|handler| handler.policy().is_none())
        {
            return Err(OutboxError::Invalid("outbox kind is reserved").into());
        }
        let mut tx = self.0.options.store.begin().await?;
        let item = self.0.outbox_insert(tx.as_mut(), draft).await;
        match item {
            Ok(item) => {
                tx.commit().await?;
                self.0.outbox_committed(item).await
            }
            Err(error) => {
                tx.rollback().await;
                Err(error)
            }
        }
    }

    /// attempt now without moving the automatic schedule; an expired item cannot be sent again.
    pub async fn retry(&self, id: &str) -> Result<OutboxItem, PeerError> {
        self.0.outbox_run(id, Trigger::Manual).await
    }

    pub async fn cancel(&self, id: &str) -> Result<OutboxItem, PeerError> {
        self.0
            .outbox_terminal(id, OutboxStatus::Cancelled, None)
            .await?
            .ok_or_else(|| OutboxError::NotFound.into())
    }
}

impl Context {
    /// `policy`'s own schedule, or the peer's.
    pub(super) fn retry_schedule(&self, policy: Option<&dyn OutboxKind>) -> RetrySchedule {
        policy
            .and_then(OutboxKind::schedule)
            .unwrap_or_else(|| self.options.retry.clone())
    }

    pub(super) async fn outbox_start(self: &Arc<Self>) -> Result<(), PeerError> {
        if self.outbox.started.load(Relaxed) {
            return Ok(());
        }
        let _guard = self.outbox.writes.lock().await;
        if !self.outbox.started.load(Relaxed) {
            let rows = self.outbox_rows().await?;
            let kinds = self.outbox.kinds.lock().unwrap();
            let items: Vec<_> = rows
                .into_iter()
                .map(|row| row.stored.item)
                .filter(|item| {
                    item.active()
                        && (kinds.contains_key(&item.kind)
                            || item.expires_at <= self.options.clock.now())
                })
                .collect();
            self.outbox.started.store(true, Relaxed);
            drop(kinds);
            self.fire(Timer::OutboxRestore(items));
        }
        Ok(())
    }
    async fn outbox_rows(&self) -> Result<Vec<Row>, PeerError> {
        let mut tx = self.options.store.begin().await?;
        let rows = list(tx.as_mut()).await;
        tx.rollback().await;
        rows
    }

    pub(super) async fn outbox_counts(&self) -> Result<OutboxCounts, PeerError> {
        let mut counts = OutboxCounts::default();
        for row in self.outbox_rows().await? {
            counts.pending += usize::from(row.stored.item.active());
            counts.failed += usize::from(row.stored.item.status == OutboxStatus::Failed);
        }
        Ok(counts)
    }

    /// the items of `kind` still waiting to be sent.
    pub(super) async fn outbox_active(&self, kind: &str) -> Result<Vec<OutboxItem>, PeerError> {
        Ok(self
            .outbox_items(kind)
            .await?
            .into_iter()
            .filter(OutboxItem::active)
            .collect())
    }

    /// every item of `kind`, finished ones too.
    pub(super) async fn outbox_items(&self, kind: &str) -> Result<Vec<OutboxItem>, PeerError> {
        Ok(self
            .outbox_rows()
            .await?
            .into_iter()
            .map(|row| row.stored.item)
            .filter(|item| item.kind == kind)
            .collect())
    }

    pub(super) async fn outbox_failures(&self) -> Result<Vec<(OutboxItem, i64)>, PeerError> {
        Ok(self
            .outbox_rows()
            .await?
            .into_iter()
            .filter(|row| row.stored.item.status == OutboxStatus::Failed)
            .map(|row| (row.stored.item, row.updated_at))
            .collect())
    }

    pub(super) async fn outbox_insert(
        &self,
        tx: &mut dyn SocialTransaction,
        draft: OutboxDraft,
    ) -> Result<OutboxItem, PeerError> {
        let handler = self
            .outbox
            .handler(&draft.kind)
            .ok_or(OutboxError::Invalid("unknown outbox kind"))?;
        let policy = handler.policy();
        let key = RecordId::new(&draft.id).map_err(OutboxError::Invalid)?;
        let now = self.options.clock.now();
        let expires_at = draft
            .expires_at
            .unwrap_or_else(|| add_time(now, policy.map_or(30 * DAY, |h| h.expires_after())));
        if expires_at <= now || draft.payload_ref.is_empty() {
            return Err(OutboxError::Invalid("invalid outbox item").into());
        }
        let rows = list(tx).await?;
        if rows.iter().any(|row| row.key == key) {
            return Err(OutboxError::Invalid("outbox id already exists").into());
        }
        let pending = || {
            rows.iter()
                .filter(|row| row.stored.item.active() && row.stored.item.expires_at > now)
        };
        let mine = pending()
            .filter(|row| row.stored.item.target == draft.target)
            .count();
        // a friend's first waiting item sits outside the shared cap, so a backlog to others
        // (offline friends, requests kept until answered) never starves a friend; storage stays
        // under outboxPending plus the friends limit.
        if let Err(error) = self.check_limit(SocialLimitName::OutboxPending, pending().count()) {
            if mine > 0
                || !live_edge(&tx.load(&self.scope([&draft.target])).await?, &draft.target)
                    .is_some_and(is_friend)
            {
                return Err(error.into());
            }
        }
        self.check_limit(SocialLimitName::OutboxPerTarget, mine)?;
        let range = expires_at.get() - now.get();
        let max_attempts = policy
            .and_then(|h| h.max_attempts())
            .unwrap_or_else(|| self.retry_schedule(policy).attempts(range));
        let item = OutboxItem {
            id: draft.id,
            kind: draft.kind,
            target: draft.target,
            payload_ref: draft.payload_ref,
            first_sent_at: now,
            attempts: 0,
            max_attempts,
            next_attempt_at: Some(now),
            last_error: None,
            expires_at,
            status: OutboxStatus::Pending,
        };
        put(
            tx,
            &key,
            None,
            &Stored {
                item: item.clone(),
                automatic: 0,
            },
            now,
        )
        .await?;
        Ok(item)
    }

    fn outbox_publish(&self, item: &OutboxItem, failed: bool) {
        let listeners: Vec<_> = self
            .outbox
            .listeners
            .lock()
            .unwrap()
            .values()
            .cloned()
            .collect();
        let event = OutboxChanged {
            event_type: "outbox.changed",
            item: item.clone(),
        };
        for listener in listeners {
            listener(event.clone());
        }
        if let Some(hook) = self.options.on_outbox_failure.as_ref().filter(|_| failed) {
            hook(OutboxFailure {
                kind: "request-failed",
                action: "retry",
                item: item.clone(),
            });
        }
        self.changed();
    }

    pub(super) async fn outbox_committed(
        self: &Arc<Self>,
        item: OutboxItem,
    ) -> Result<OutboxItem, PeerError> {
        self.outbox_publish(&item, false);
        self.outbox_run(&item.id, Trigger::Scheduled).await
    }

    async fn outbox_arm(self: &Arc<Self>) -> Result<(), PeerError> {
        let _guard = self.outbox.writes.lock().await;
        let rows = self.outbox_rows().await?;
        let mut timer = self.outbox.timer.lock().unwrap();
        if self.outbox.closed.load(Relaxed) {
            return Ok(());
        }
        let flight = self.outbox.flight.lock().unwrap();
        let next = rows
            .iter()
            .map(|row| &row.stored.item)
            .filter(|item| item.active() && !flight.contains_key(&item.id))
            .map(|item| self.outbox.due(item))
            .min();
        if next != timer.as_ref().map(|(at, _)| *at) {
            if let Some((_, cancel)) = timer.take() {
                cancel.cancel();
            }
            *timer = next.map(|at| (at, self.schedule(at, Timer::OutboxDue(at))));
        }
        Ok(())
    }

    pub(super) async fn outbox_sweep(
        self: &Arc<Self>,
        due: Option<UnixMillis>,
        target: Option<PeerKey>,
        kind: Option<String>,
    ) -> Result<(), PeerError> {
        if let Some(at) = due {
            let mut timer = self.outbox.timer.lock().unwrap();
            if timer.as_ref().is_none_or(|(current, _)| *current != at) {
                return Ok(());
            }
            timer.take();
        }
        let items = self
            .outbox_rows()
            .await?
            .into_iter()
            .map(|row| row.stored.item)
            .filter(|item| {
                item.active()
                    && target.as_ref().is_none_or(|to| to == &item.target)
                    && kind.as_ref().is_none_or(|kind| kind == &item.kind)
            });
        self.outbox_sweep_items(items, due.is_none(), target.is_some())
            .await
    }

    pub(super) async fn outbox_sweep_items(
        self: &Arc<Self>,
        items: impl IntoIterator<Item = OutboxItem>,
        opportunistic: bool,
        targeted: bool,
    ) -> Result<(), PeerError> {
        let now = self.options.clock.now();
        let mut attempts = tokio::task::JoinSet::new();
        for item in items {
            let trigger = if self.outbox.due(&item) <= now {
                Trigger::Scheduled
            } else if opportunistic
                && self.outbox.handler(&item.kind).is_some_and(|handler| {
                    targeted
                        || item.last_error.as_deref() != Some(OUTBOX_UNREACHABLE)
                        || handler.retry_early_after_unreachable()
                })
            {
                Trigger::Reachable
            } else {
                continue;
            };
            let ctx = Arc::clone(self);
            attempts.spawn(async move { ctx.outbox_run(&item.id, trigger).await });
        }
        while let Some(result) = attempts.join_next().await {
            if let Err(error) = result.map_err(std::io::Error::other)? {
                if !matches!(error, PeerError::Outbox(OutboxError::Expired)) {
                    self.finding("outbox_attempt_failed", error);
                }
            }
        }
        self.outbox_arm().await
    }

    async fn outbox_run(
        self: &Arc<Self>,
        id: &str,
        trigger: Trigger,
    ) -> Result<OutboxItem, PeerError> {
        let result = self.outbox_attempt(id, trigger).await;
        let armed = self.outbox_arm().await;
        result.and_then(|item| armed.map(|()| item))
    }

    async fn outbox_attempt(
        self: &Arc<Self>,
        id: &str,
        trigger: Trigger,
    ) -> Result<OutboxItem, PeerError> {
        use OutboxStatus::*;
        let guard = self.outbox.writes.lock().await;
        let mut attempts = 0;
        let row = loop {
            let mut tx = self.options.store.begin().await?;
            let started: Result<_, PeerError> = async {
                let mut row = load(tx.as_mut(), id).await?.ok_or(OutboxError::NotFound)?;
                let item = &mut row.stored.item;
                let now = self.options.clock.now();
                if !(item.active() || (trigger == Trigger::Manual && item.status == Failed)) {
                    if trigger == Trigger::Manual {
                        return Err(
                            OutboxError::Invalid("outbox item is no longer retryable").into()
                        );
                    }
                    return Ok((row, false));
                }
                if trigger == Trigger::Scheduled && self.outbox.due(item) > now {
                    return Ok((row, false));
                }
                if now >= item.expires_at {
                    return Err(OutboxError::Expired.into());
                }
                if self.outbox.flight.lock().unwrap().contains_key(id)
                    || self.outbox.closed.load(Relaxed)
                {
                    return Ok((row, false));
                }
                if self.outbox.handler(&item.kind).is_none() {
                    return Err(OutboxError::Invalid("unknown outbox kind").into());
                }
                item.attempts += 1;
                put(tx.as_mut(), &row.key, Some(row.revision), &row.stored, now).await?;
                row.revision += 1;
                Ok((row, true))
            }
            .await;
            let started = match started {
                Ok((row, true)) => tx
                    .commit()
                    .await
                    .map(|()| (row, true))
                    .map_err(PeerError::from),
                result => {
                    tx.rollback_checked().await?;
                    result
                }
            };
            match started {
                Ok((row, true)) => break row,
                Err(PeerError::Social(SocialError::Store(SocialStoreError::Conflict {
                    ..
                }))) if attempts < MAX_WRITE_ATTEMPTS - 1 => {
                    attempts += 1;
                    tokio::task::yield_now().await;
                }
                result => {
                    drop(guard);
                    if matches!(result, Err(PeerError::Outbox(OutboxError::Expired))) {
                        self.outbox_terminal(id, Failed, None).await?;
                    }
                    return result.map(|(row, _)| row.stored.item);
                }
            }
        };
        let stop = Arc::new(Notify::new());
        self.outbox
            .flight
            .lock()
            .unwrap()
            .insert(id.to_owned(), stop.clone());
        let flight = Flight {
            outbox: &self.outbox,
            id,
        };
        drop(guard);
        let item = &row.stored.item;
        self.outbox_publish(item, false);
        self.outbox_arm().await?;
        let (expire, expiry) = oneshot::channel();
        let expiry_guard = Deadline(self.options.clock.schedule(
            item.expires_at,
            Box::new(move || {
                let _ = expire.send(());
            }),
        ));
        let handler = self.outbox.handler(&item.kind).expect("registered kind");
        let policy = handler.policy();
        let sent = if self.options.clock.now() >= item.expires_at {
            OutboxDelivery::Retry("expired".into())
        } else {
            tokio::select! {
                biased;
                _ = stop.notified() => OutboxDelivery::Retry("closed".into()),
                _ = expiry => OutboxDelivery::Retry("expired".into()),
                result = handler.send(self, item) => result,
            }
        };
        drop(expiry_guard);
        let guard = self.outbox.writes.lock().await;
        let mut attempts = 0;
        let (item, changed, failed) = loop {
            let mut tx = self.options.store.begin().await?;
            let settled: Result<_, PeerError> = async {
                let mut current = load(tx.as_mut(), id).await?.ok_or(OutboxError::NotFound)?;
                if current.revision != row.revision {
                    return Ok((current.stored.item, false, false));
                }
                let now = self.options.clock.now();
                let stored = &mut current.stored;
                let item = &mut stored.item;
                let prior = item.status;
                let consume = stored.automatic == 0 || trigger == Trigger::Scheduled;
                stored.automatic += u64::from(consume);
                let expired = now >= item.expires_at;
                let exhausted = prior == Failed
                    || (policy.and_then(|h| h.max_attempts()).is_some()
                        && stored.automatic >= item.max_attempts);
                let permanent = matches!(sent, OutboxDelivery::Fail(_));
                let (status, reason) = match &sent {
                    OutboxDelivery::Accepted => (Delivered, None),
                    OutboxDelivery::Cancelled => (Cancelled, None),
                    OutboxDelivery::Fail(reason) => (Failed, Some(reason.clone())),
                    OutboxDelivery::Retry(_) if expired => (Failed, Some("expired".into())),
                    OutboxDelivery::Retry(reason) => (
                        if exhausted { Failed } else { Waiting },
                        Some(reason.clone()),
                    ),
                };
                item.last_error = reason.map(|message| message.chars().take(512).collect());
                item.status = status;
                if status != Waiting {
                    item.next_attempt_at = None;
                } else if consume {
                    let delay = self
                        .retry_schedule(policy)
                        .delay(stored.automatic - 1, now.get() - item.first_sent_at.get());
                    item.next_attempt_at = Some(add_time(now, delay).min(item.expires_at));
                }
                if permanent {
                    handler.cancel(self, tx.as_mut(), item).await?;
                }
                put(
                    tx.as_mut(),
                    &current.key,
                    Some(current.revision),
                    stored,
                    now,
                )
                .await?;
                Ok((
                    stored.item.clone(),
                    true,
                    status == Failed && prior != Failed,
                ))
            }
            .await;
            let settled = match settled {
                Ok((item, true, failed)) => tx
                    .commit()
                    .await
                    .map(|()| (item, true, failed))
                    .map_err(PeerError::from),
                other => {
                    tx.rollback_checked().await?;
                    other
                }
            };
            match settled {
                Err(PeerError::Social(SocialError::Store(SocialStoreError::Conflict {
                    ..
                }))) if attempts < MAX_WRITE_ATTEMPTS - 1 => {
                    attempts += 1;
                    tokio::task::yield_now().await;
                }
                other => break other?,
            }
        };
        drop(flight);
        drop(guard);
        if changed {
            self.outbox_publish(&item, failed);
        }
        Ok(item)
    }

    pub(super) async fn outbox_delivered(
        self: &Arc<Self>,
        id: &str,
        kind: &str,
        target: &PeerKey,
    ) -> Result<(), PeerError> {
        self.outbox_terminal(id, OutboxStatus::Delivered, Some((kind, target)))
            .await?;
        Ok(())
    }

    pub(super) async fn outbox_cancel_matching(
        self: &Arc<Self>,
        id: &str,
        kind: &str,
        target: &PeerKey,
    ) -> Result<(), PeerError> {
        self.outbox_terminal(id, OutboxStatus::Cancelled, Some((kind, target)))
            .await?;
        Ok(())
    }

    async fn outbox_terminal(
        self: &Arc<Self>,
        id: &str,
        status: OutboxStatus,
        verify: Option<(&str, &PeerKey)>,
    ) -> Result<Option<OutboxItem>, PeerError> {
        use OutboxStatus::*;
        let guard = self.outbox.writes.lock().await;
        let mut tx = self.options.store.begin().await?;
        let updated = async {
            let Some(mut row) = load(tx.as_mut(), id).await? else {
                return Ok::<_, PeerError>(None);
            };
            let item = &mut row.stored.item;
            if let Some((kind, target)) = verify {
                if item.kind != kind || &item.target != target {
                    return Ok(None);
                }
            }
            if status == Cancelled && item.status == Delivered {
                if verify.is_some() {
                    return Ok(None);
                }
                return Err(OutboxError::Invalid("outbox item was already delivered").into());
            }
            let changed = if status == Cancelled {
                item.status != Cancelled
            } else {
                item.active()
            };
            if changed {
                item.status = status;
                item.next_attempt_at = None;
                if status == Failed {
                    item.last_error = Some("expired".into());
                } else if status == Delivered {
                    item.last_error = None;
                } else {
                    if let Some(handler) = self.outbox.handler(&item.kind) {
                        handler.cancel(self, tx.as_mut(), item).await?;
                    }
                }
                put(
                    tx.as_mut(),
                    &row.key,
                    Some(row.revision),
                    &row.stored,
                    self.options.clock.now(),
                )
                .await?;
            }
            Ok(Some((row.stored.item, changed)))
        }
        .await;
        let result = match updated {
            Ok(Some((item, true))) => {
                tx.commit().await?;
                if let Some(stop) = self.outbox.flight.lock().unwrap().get(id) {
                    stop.notify_one();
                }
                drop(guard);
                self.outbox_publish(&item, status == Failed);
                self.outbox_arm().await?;
                Some(item)
            }
            other => {
                tx.rollback().await;
                other?.map(|(item, _)| item)
            }
        };
        Ok(result)
    }
}

struct Flight<'a> {
    outbox: &'a Outbox,
    id: &'a str,
}

impl Drop for Flight<'_> {
    fn drop(&mut self) {
        self.outbox.flight.lock().unwrap().remove(self.id);
    }
}

struct Deadline(Cancel);

impl Drop for Deadline {
    fn drop(&mut self) {
        self.0.cancel();
    }
}
