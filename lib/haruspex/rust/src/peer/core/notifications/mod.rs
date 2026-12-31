mod policy;
mod sources;
#[cfg(test)]
mod tests;

use std::{
    cmp::Ordering,
    collections::{BTreeMap, HashMap, HashSet},
    panic::{catch_unwind, AssertUnwindSafe},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering::Relaxed},
        Arc, Mutex, Weak,
    },
};

use crate::{
    identity::PeerKey,
    inbox::{read_model::*, InboxState, InboxStore},
    protocol::GroupAnswer,
    social::{OrderedCursor, RequestId, SocialLimitName, SocialSnapshot, ORDERED_PAGE_MAX},
};

use super::{settings, Cancel, ChangeHook, Context, LinkRequestHook, PeerCore, PeerError, State};
use policy::DeliveryWindow;
pub(super) use sources::invite_actions;

const UNDO_MS: i64 = 5000;

pub struct PeerInbox<'a>(&'a PeerCore);
pub struct PeerNotifications<'a>(&'a PeerCore);

/// a one-shot, five-second undo; a sibling or later local write takes precedence.
pub struct InboxUndo {
    pub undo_ms: i64,
    until: i64,
    context: Weak<Context>,
    changes: Vec<(String, EntryStatus, Option<String>)>,
}

impl InboxUndo {
    pub(crate) fn available_on(&self, peer: &PeerCore) -> bool {
        self.context.ptr_eq(&peer.inner.weak) && peer.inner.options.clock.now().get() < self.until
    }

    pub async fn undo(self) -> InboxResult {
        let ctx = self
            .context
            .upgrade()
            .ok_or(InboxCommandError::UndoExpired)?;
        if ctx.options.clock.now().get() >= self.until {
            return Err(InboxCommandError::UndoExpired);
        }
        ctx.write_inbox_states(self.changes).await.map_err(failed)?;
        Ok(InboxActionResult::default())
    }
}

impl PeerCore {
    pub fn inbox(&self) -> PeerInbox<'_> {
        PeerInbox(self)
    }

    pub fn notifications(&self) -> PeerNotifications<'_> {
        PeerNotifications(self)
    }

    pub fn subscribe_events(&self, listener: PeerEventListener) -> Cancel {
        self.inner.inbox_events.subscribe_event(listener)
    }

    /// wire to `LinkHostOptions::on_link_request` when an intake host shares this inbox.
    pub fn link_request_hook(&self) -> LinkRequestHook {
        let weak = Arc::downgrade(&self.inner);
        Arc::new(move |peer, at| {
            if let Some(ctx) = weak.upgrade() {
                ctx.add_inbox_entry(entry(
                    "device-link",
                    &format!("{}:{}", peer.canonical_text().unwrap_or_default(), at.get()),
                    at.get(),
                    Some(person(&peer, None)),
                    "inbox-notification-device-link",
                ));
            }
        })
    }
}

impl PeerInbox<'_> {
    /// signal a committed change made by a host-owned inbox delivery adapter.
    pub fn refresh(&self) {
        self.0.inner.changed();
    }

    /// newest first; pass `next` as `after` to fetch the next page.
    pub async fn list(&self, options: InboxListOptions) -> Result<InboxPage, PeerError> {
        let mut items = self.0.inner.read_inbox().await?;
        items.retain(|row| options.filter.matches(row));
        let total = items.len();
        if let Some(after) = options.after {
            items.retain(|row| {
                row.created_at < after.at
                    || (row.created_at == after.at && cmp_id(&row.id, &after.id).is_gt())
            });
        }
        let limit = options.limit.unwrap_or(50).clamp(1, ORDERED_PAGE_MAX);
        let next = (items.len() > limit).then(|| OrderedCursor {
            at: items[limit - 1].created_at,
            id: items[limit - 1].id.clone(),
        });
        items.truncate(limit);
        Ok(InboxPage { items, next, total })
    }

    pub fn subscribe(&self, listener: ChangeHook) -> Cancel {
        self.0.inner.inbox_events.changes.add(listener)
    }

    pub async fn set_state(&self, id: &str, state: InboxEntryState) -> InboxResult {
        self.set_state_inner(id, state, false, false).await
    }

    pub(super) async fn set_share_state(
        &self,
        id: &str,
        state: InboxEntryState,
        restore: bool,
    ) -> InboxResult {
        self.set_state_inner(id, state, true, restore).await
    }

    async fn set_state_inner(
        &self,
        id: &str,
        state: InboxEntryState,
        share_only: bool,
        restore: bool,
    ) -> InboxResult {
        let ctx = &self.0.inner;
        let row = find(ctx, id).await?;
        if share_only && row.kind != "share" {
            return Err(InboxCommandError::NotFound);
        }
        if (restore && row.state != InboxEntryState::Dismissed)
            || (!restore
                && row.state.handled()
                && state != InboxEntryState::Dismissed
                && state != row.state)
        {
            return Err(InboxCommandError::InvalidState);
        }
        if row.state != state {
            write(ctx, id, state).await?;
        }
        Ok(InboxActionResult::default())
    }

    pub async fn act(&self, id: &str, action: &str) -> InboxResult {
        let ctx = &self.0.inner;
        let row = find(ctx, id).await?;
        if row.state.handled() || !row.actions.iter().any(|item| item.id == action) {
            return Err(InboxCommandError::InvalidAction);
        }
        let target = row.target.id;
        match (row.kind.as_str(), action) {
            ("knock", "accept" | "decline" | "ignore") => {
                use super::KnockAnswer;
                let answer = match action {
                    "accept" => KnockAnswer::Accept,
                    "decline" => KnockAnswer::Deny,
                    _ => KnockAnswer::Ignore,
                };
                let id = uuid::Uuid::parse_str(&target).map_err(failed)?;
                self.0
                    .access()
                    .respond_to_knock(id, answer, Default::default())
                    .await
                    .map_err(failed)?;
            }
            ("friend-request", "accept" | "decline" | "ignore") => {
                let from = row.from.ok_or(InboxCommandError::InvalidAction)?.id;
                let id = RequestId::new(target).map_err(failed)?;
                match action {
                    "accept" => self.0.accept_request(&from, &id).await,
                    "decline" => self.0.decline_request(&from, &id).await,
                    _ => self.0.ignore_request(&from, &id).await,
                }
                .map_err(failed)?;
            }
            ("request-failed", "retry") => {
                self.0.outbox().retry(&target).await.map_err(failed)?;
            }
            ("group-invite", "accept" | "decline") if id.starts_with("group-invite:") => {
                let answer = if action == "accept" {
                    GroupAnswer::Accept
                } else {
                    GroupAnswer::Decline
                };
                self.0
                    .respond_to_group_invite(&target, answer)
                    .await
                    .map_err(failed)?;
            }
            ("share", "dismiss") => {
                return self
                    .set_share_state(id, InboxEntryState::Dismissed, false)
                    .await;
            }
            (_, "open" | "dismiss") if id.starts_with("item:") => {
                let store = ctx.inbox();
                let item = store
                    .get(&target)
                    .await
                    .map_err(failed)?
                    .ok_or(InboxCommandError::NotFound)?;
                if action == "open" {
                    self.set_state(id, InboxEntryState::Read).await?;
                    return Ok(InboxActionResult {
                        open: Some(item.open.clone()),
                    });
                }
                store
                    .set_state(
                        &target,
                        item.envelope.rev,
                        InboxState::Dismissed,
                        ctx.options.clock.now().get(),
                    )
                    .await
                    .map_err(failed)?;
                write(ctx, id, InboxEntryState::Dismissed).await?;
            }
            _ => return Err(InboxCommandError::InvalidAction),
        }
        Ok(InboxActionResult::default())
    }

    pub async fn dismiss_all(&self, filter: InboxFilter) -> Result<InboxUndo, InboxCommandError> {
        let ctx = &self.0.inner;
        let mut before: HashMap<_, _> = ctx
            .read_inbox()
            .await
            .map_err(failed)?
            .into_iter()
            .filter(|row| row.state != InboxEntryState::Dismissed && filter.matches(row))
            .map(|row| {
                (
                    row.id,
                    EntryStatus {
                        state: row.state,
                        resolution: row.resolution,
                    },
                )
            })
            .collect();
        let changes = before
            .keys()
            .map(|id| (id.clone(), status(ctx, InboxEntryState::Dismissed), None))
            .collect();
        let written = ctx.write_inbox_states(changes).await.map_err(failed)?;
        Ok(InboxUndo {
            undo_ms: UNDO_MS,
            until: ctx.options.clock.now().get() + UNDO_MS,
            context: Arc::downgrade(ctx),
            changes: written
                .into_iter()
                .filter_map(|row| {
                    let id = row.record.envelope.id;
                    Some((
                        id.clone(),
                        before.remove(&id)?,
                        Some(row.record.envelope.hlc),
                    ))
                })
                .collect(),
        })
    }
}

impl PeerNotifications<'_> {
    pub async fn set_context(&self, context: NotificationContext) -> Result<(), PeerError> {
        let _guard = self.0.inner.notification_guard().await;
        *self.0.inner.inbox_events.viewing.lock().unwrap() = context.clone();
        if context.focused {
            if let Some(thread) = context.thread {
                self.0.inner.mark_viewed_thread(&thread).await?;
                if self.0.inner.clear_chat_notices(&thread) {
                    self.0.inner.changed();
                }
            }
        }
        Ok(())
    }

    pub async fn list(
        &self,
        filter: Option<NotificationFilter>,
    ) -> Result<Vec<Notification>, PeerError> {
        let ctx = &self.0.inner;
        let rows = ctx.read_inbox().await?;
        let mut notifications = policy::coalesced(
            &rows,
            &ctx.notification_policy().await?,
            ctx.options.clock.now().get(),
        );
        if let Some(filter) = filter {
            notifications.retain(|item| filter(item));
        }
        Ok(notifications)
    }

    pub fn subscribe(
        &self,
        listener: NotificationSink,
        filter: Option<NotificationFilter>,
    ) -> Cancel {
        self.0.subscribe_events(Arc::new(move |event| {
            if let PeerEvent::Notification { notification } = event {
                if filter.as_ref().is_none_or(|filter| filter(&notification)) {
                    listener(notification);
                }
            }
        }))
    }

    pub async fn mark_read(&self, entry_id: &str) -> InboxResult {
        self.0
            .inbox()
            .set_state(entry_id, InboxEntryState::Read)
            .await
    }

    pub async fn mark_all_read(&self, filter: InboxFilter) -> InboxResult {
        let ctx = &self.0.inner;
        let changes = ctx
            .read_inbox()
            .await
            .map_err(failed)?
            .into_iter()
            .filter(|row| row.state == InboxEntryState::Unread && filter.matches(row))
            .map(|row| (row.id, status(ctx, InboxEntryState::Read), None))
            .collect();
        ctx.write_inbox_states(changes).await.map_err(failed)?;
        Ok(InboxActionResult::default())
    }

    pub async fn policy(&self) -> Result<NotificationPolicy, PeerError> {
        self.0.inner.notification_policy().await
    }

    pub async fn set_policy(&self, policy: NotificationPolicy) -> InboxResult {
        if !policy.valid() {
            return Err(InboxCommandError::InvalidPolicy);
        }
        let ctx = &self.0.inner;
        ctx.ensure_hydrated().await.map_err(failed)?;
        let _changed = ctx.changed_on_return();
        let _state = ctx.state.lock().await;
        ctx.write_notification_policy(policy)
            .await
            .map_err(failed)?;
        Ok(InboxActionResult::default())
    }
}

fn failed(_: impl Sized) -> InboxCommandError {
    InboxCommandError::Failed
}

async fn find(ctx: &Context, id: &str) -> Result<InboxEntry, InboxCommandError> {
    ctx.read_inbox()
        .await
        .map_err(failed)?
        .into_iter()
        .find(|row| row.id == id)
        .ok_or(InboxCommandError::NotFound)
}

fn status(ctx: &Context, state: InboxEntryState) -> EntryStatus {
    EntryStatus {
        state,
        resolution: state.handled().then(|| InboxResolution {
            how: match state {
                InboxEntryState::Resolved => "resolved",
                InboxEntryState::Ignored => "ignored",
                _ => "dismissed",
            }
            .to_owned(),
            at: ctx.options.clock.now().get(),
        }),
    }
}

async fn write(ctx: &Context, id: &str, state: InboxEntryState) -> Result<(), InboxCommandError> {
    ctx.write_inbox_states(vec![(id.to_owned(), status(ctx, state), None)])
        .await
        .map_err(failed)?;
    Ok(())
}

struct Listeners<T> {
    next: AtomicU64,
    hooks: Arc<Mutex<BTreeMap<u64, T>>>,
}

impl<T: Clone + Send + 'static> Listeners<T> {
    fn add(&self, listener: T) -> Cancel {
        let id = self.next.fetch_add(1, Relaxed);
        self.hooks.lock().unwrap().insert(id, listener);
        let hooks = Arc::downgrade(&self.hooks);
        Cancel::new(move || {
            if let Some(hooks) = hooks.upgrade() {
                hooks.lock().unwrap().remove(&id);
            }
        })
    }

    fn notify(&self, mut emit: impl FnMut(T)) {
        let listeners: Vec<_> = self.hooks.lock().unwrap().values().cloned().collect();
        for listener in listeners {
            let _ = catch_unwind(AssertUnwindSafe(|| emit(listener)));
        }
    }
}

impl<T> Default for Listeners<T> {
    fn default() -> Self {
        Self {
            next: AtomicU64::default(),
            hooks: Arc::default(),
        }
    }
}

#[derive(Default)]
pub(super) struct Events {
    changes: Listeners<ChangeHook>,
    events: Listeners<PeerEventListener>,
    ephemeral: Mutex<Vec<InboxEntry>>,
    seen: Mutex<HashMap<String, u64>>,
    sequence: AtomicU64,
    window: Mutex<DeliveryWindow>,
    sound_window: Mutex<DeliveryWindow>,
    scheduled: Mutex<bool>,
    dirty: AtomicBool,
    viewing: Mutex<NotificationContext>,
    viewing_gate: tokio::sync::Mutex<()>,
}

impl Events {
    fn subscribe_event(&self, listener: PeerEventListener) -> Cancel {
        self.events.add(listener)
    }

    pub(super) fn emit(&self, event: PeerEvent) {
        self.events.notify(|listener| listener(event.clone()));
    }

    pub(super) fn changed(&self, ctx: &Context) {
        self.dirty.store(true, Relaxed);
        let mut scheduled = self.scheduled.lock().unwrap();
        if *scheduled {
            return;
        }
        *scheduled = true;
        let weak = ctx.weak.clone();
        ctx.tasks.lock().unwrap().spawn_on(
            async move {
                let Some(ctx) = weak.upgrade() else { return };
                loop {
                    {
                        let mut scheduled = ctx.inbox_events.scheduled.lock().unwrap();
                        if !ctx.inbox_events.dirty.swap(false, Relaxed) {
                            *scheduled = false;
                            break;
                        }
                    }
                    ctx.publish_inbox_changes().await;
                }
            },
            &ctx.runtime,
        );
    }
}

impl Context {
    pub(super) async fn notification_guard(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.inbox_events.viewing_gate.lock().await
    }

    pub(super) fn notification_context(&self) -> NotificationContext {
        self.inbox_events.viewing.lock().unwrap().clone()
    }

    pub(super) async fn chat_sound(&self, row: &InboxEntry) -> Result<(), PeerError> {
        let now = self.options.clock.now().get();
        if let Some(notification) =
            policy::notification_for(row, &self.notification_policy().await?, now)
        {
            if self
                .inbox_events
                .sound_window
                .lock()
                .unwrap()
                .admits(&notification, now)
            {
                self.inbox_events
                    .emit(PeerEvent::ChatSound { notification });
            }
        }
        Ok(())
    }

    async fn notification_policy(&self) -> Result<NotificationPolicy, PeerError> {
        let mut tx = self.options.store.begin().await?;
        let values = settings::load_values(tx.as_mut()).await;
        tx.rollback().await;
        Ok(values?
            .get("notification_policy")
            .and_then(settings::notification_policy)
            .or_else(|| self.options.notify_policy.clone())
            .unwrap_or_default())
    }

    pub(super) async fn prime_inbox(&self, state: &State) {
        let Ok(social) = self.read(self.scope(state.known.iter())).await else {
            return;
        };
        let Ok(rows) = self.inbox_sources(&social).await else {
            return;
        };
        self.inbox_events
            .seen
            .lock()
            .unwrap()
            .extend(rows.into_iter().map(|row| (row.id, 0)));
    }

    async fn read_inbox(&self) -> Result<Vec<InboxEntry>, PeerError> {
        self.ensure_hydrated().await?;
        let state = self.state.lock().await;
        let social = self.read(self.scope(state.known.iter())).await?;
        self.inbox_rows(&social).await
    }

    async fn inbox_sources(&self, social: &SocialSnapshot) -> Result<Vec<InboxEntry>, PeerError> {
        let now = self.options.clock.now().get();
        let mut rows = sources::requests(social, now);
        rows.extend(sources::knocks(self).await?);
        rows.extend(sources::invite_joins(self).await?);
        rows.extend(super::groups::inbox_invites(self).await?);
        rows.extend(sources::items(self, social, now).await);
        rows.extend(sources::device_security(self, now).await?);
        for (item, at) in self.outbox_failures().await? {
            if item.kind == super::chat::CHAT_OUTBOX {
                continue;
            }
            let mut row = entry(
                "request-failed",
                &item.id,
                at,
                Some(person(&item.target, None)),
                "inbox-notification-request-failed",
            );
            if item.expires_at.get() > now {
                row.actions.push(action(
                    "retry",
                    "inbox-outbox-retry",
                    InboxActionRole::Primary,
                ));
            }
            rows.push(row);
        }
        Ok(rows)
    }

    async fn inbox_rows(&self, social: &SocialSnapshot) -> Result<Vec<InboxEntry>, PeerError> {
        let mut rows = self.inbox_sources(social).await?;
        rows.extend(self.inbox_events.ephemeral.lock().unwrap().iter().cloned());
        let saved = self.inbox_states().await?;
        for row in &mut rows {
            if let Some(status) = saved.get(&row.id) {
                // older inboxes wrote dismissal on the item itself; a saved restore supersedes it.
                let restored_share = row.kind == "share"
                    && row.state == InboxEntryState::Dismissed
                    && !status.state.handled();
                if !row.state.handled()
                    || status.state == InboxEntryState::Dismissed
                    || restored_share
                {
                    row.state = status.state;
                    row.resolution.clone_from(&status.resolution);
                }
            }
            if row.state.handled() {
                row.actions.clear();
            }
        }
        rows.sort_by(newest);
        Ok(rows)
    }

    pub(super) async fn inbox_counts(
        &self,
        social: &SocialSnapshot,
    ) -> Result<(InboxCounts, super::ShareCounts), PeerError> {
        let mut counts = InboxCounts::default();
        let mut shares = super::ShareCounts::default();
        for row in self.inbox_rows(social).await? {
            if row.kind == "share" && !row.state.handled() {
                shares.total += 1;
                shares.unread += usize::from(row.state == InboxEntryState::Unread);
            }
            let kind = counts.by_kind.entry(row.kind).or_default();
            if row.state == InboxEntryState::Unread {
                kind.unread += 1;
                counts.unread += 1;
            }
            if !row.state.handled()
                && row
                    .actions
                    .iter()
                    .any(|action| action.role == InboxActionRole::Primary)
            {
                kind.actionable += 1;
                counts.actionable += 1;
            }
        }
        Ok((counts, shares))
    }

    pub(super) fn add_inbox_entry(&self, row: InboxEntry) {
        let mut ephemeral = self.inbox_events.ephemeral.lock().unwrap();
        if ephemeral.iter().any(|old| old.id == row.id) {
            return;
        }
        ephemeral.push(row);
        let excess = ephemeral
            .len()
            .saturating_sub(self.options.limits.get(SocialLimitName::InboxItems));
        ephemeral.drain(..excess);
        drop(ephemeral);
        self.changed();
    }

    pub(super) fn clear_chat_notices(&self, thread: &str) -> bool {
        let mut entries = self.inbox_events.ephemeral.lock().unwrap();
        let before = entries.len();
        entries.retain(|row| row.kind != "chat-message" || row.target.id != thread);
        entries.len() != before
    }

    pub(super) fn note_limit(&self, limit: SocialLimitName) {
        let now = self.options.clock.now().get();
        self.add_inbox_entry(entry(
            "system",
            &format!("limit:{}:{}", limit.as_str(), now / 60_000),
            now,
            None,
            "inbox-notification-system",
        ));
    }

    pub(super) fn check_limit(
        &self,
        limit: SocialLimitName,
        current: usize,
    ) -> Result<(), crate::social::LimitReached> {
        self.options
            .limits
            .check(limit, current)
            .inspect_err(|_| self.note_limit(limit))
    }

    async fn publish_inbox_changes(&self) {
        let Ok(rows) = self.read_inbox().await else {
            return;
        };
        let events = &self.inbox_events;
        let local_policy = self.notification_policy().await.ok();
        let live: HashSet<_> = rows.iter().map(|row| row.id.as_str()).collect();
        let sequence = events.sequence.fetch_add(1, Relaxed) + 1;
        for row in rows.iter().rev() {
            if events
                .seen
                .lock()
                .unwrap()
                .insert(row.id.clone(), sequence)
                .is_some()
            {
                continue;
            }
            events.emit(PeerEvent::InboxEntry { entry: row.clone() });
            let now = self.options.clock.now().get();
            if let Some(notification) = local_policy
                .as_ref()
                .and_then(|policy| policy::notification_for(row, policy, now))
            {
                if events.window.lock().unwrap().admits(&notification, now) {
                    if let Some(sink) = &self.options.notify {
                        let _ = catch_unwind(AssertUnwindSafe(|| sink(notification.clone())));
                    }
                    events.emit(PeerEvent::Notification { notification });
                }
            }
        }
        let budget = self.options.limits.get(SocialLimitName::InboxItems);
        let mut seen = events.seen.lock().unwrap();
        let excess = seen
            .len()
            .saturating_sub((live.len() + budget).max(budget * 2));
        if excess > 0 {
            let mut stale: Vec<_> = seen
                .iter()
                .filter(|(id, _)| !live.contains(id.as_str()))
                .map(|(id, seen)| (*seen, id.clone()))
                .collect();
            stale.sort_unstable();
            for (_, id) in stale.into_iter().take(excess) {
                seen.remove(&id);
            }
        }
        drop(seen);
        events.changes.notify(|listener| listener());
    }
}

fn cmp_id(a: &str, b: &str) -> Ordering {
    a.cmp(b)
}

fn newest(a: &InboxEntry, b: &InboxEntry) -> Ordering {
    b.created_at
        .cmp(&a.created_at)
        .then_with(|| cmp_id(&a.id, &b.id))
}

pub(super) fn person(key: &PeerKey, name: Option<&str>) -> InboxPerson {
    let key_text = key.canonical_text().unwrap_or_default();
    let hash = key_text.bytes().fold(0x811c9dc5_u32, |hash, byte| {
        (hash ^ u32::from(byte)).wrapping_mul(0x01000193)
    });
    let name = name
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            if key_text.len() > 20 {
                format!("{}...{}", &key_text[..16], &key_text[key_text.len() - 4..])
            } else {
                key_text.clone()
            }
        });
    let initials = name
        .split_whitespace()
        .take(2)
        .filter_map(|part| part.chars().next())
        .flat_map(char::to_uppercase)
        .collect();
    let tone = [
        "pink", "violet", "blue", "green", "orange", "yellow", "teal", "rose",
    ][hash as usize % 8]
        .to_owned();
    InboxPerson {
        id: key.clone(),
        name,
        initials,
        tone,
        description: String::new(),
        profile: None,
    }
}

pub(super) fn entry(
    kind: &str,
    id: &str,
    created_at: i64,
    from: Option<InboxPerson>,
    summary: &str,
) -> InboxEntry {
    InboxEntry {
        id: format!("{kind}:{id}"),
        kind: kind.to_owned(),
        app: None,
        from,
        summary: InboxMessage::key(summary),
        created_at,
        state: InboxEntryState::Unread,
        resolution: None,
        actions: Vec::new(),
        target: InboxTarget {
            kind: kind.to_owned(),
            id: id.to_owned(),
        },
    }
}

pub(super) fn resolve(row: &mut InboxEntry, state: InboxEntryState, how: &str, at: i64) {
    row.state = state;
    row.resolution = Some(InboxResolution {
        how: how.to_owned(),
        at,
    });
}

fn action(id: &str, label: &str, role: InboxActionRole) -> InboxEntryAction {
    InboxEntryAction {
        id: id.to_owned(),
        label: label.to_owned(),
        role,
    }
}
