//! the chat facade: one thread model for any member count, history read a page at a time, read
//! markers synced between an identity's devices. every message travels sealed: `send` stores it
//! and queues it in the generic outbox, whose `chat-message` kind seals it through the `SealPort`
//! and hands only ciphertext to the `CiphertextCarrier`; `receive` opens through the same port.
//! without a seal (`PeerOptions::chat`), `open` and `send` answer `unavailable` and nothing is
//! stored or sent: there is no plaintext path. remove with this directory, the `chat` lines in
//! `core/mod.rs`, and the bridge `chat_*` methods.

mod records;
#[cfg(feature = "seal")]
mod seal;
mod send;
#[cfg(test)]
mod tests;

use std::{
    collections::{BTreeMap, HashMap},
    panic::{catch_unwind, AssertUnwindSafe},
    sync::{
        atomic::{AtomicU64, Ordering::Relaxed},
        Arc, Mutex, Weak,
    },
};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::{
    identity::PeerKey,
    social::{
        LimitReached, OrderedCursor, OrderedPage, SocialLimitName, SocialTransaction, UnixMillis,
        ORDERED_PAGE_MAX,
    },
};

use super::{
    limits::{is_friend, live_edge},
    outbox::OutboxStatus,
    Cancel, Context, PeerCore, PeerError,
};
use records::{list_threads, load_thread, page_messages};
#[cfg(any(test, feature = "test-utils", feature = "iroh"))]
pub(crate) use records::{write_chat_history, ThreadRecord};
#[cfg(feature = "seal")]
pub use seal::ManagedSeal;
#[cfg(feature = "seal")]
pub(super) use seal::{unframe, wire_item};
#[cfg(feature = "seal")]
pub(super) use send::{carry_all, receive};
pub(super) use send::{ChatOutbox, CHAT_OUTBOX};

pub const CHAT_CONTENT_TYPE: &str = "haruspex:chat";
/// how many messages after the read marker are looked at to count unread ones.
pub const CHAT_UNREAD_SCAN: usize = 100;

/// a position in a thread's history: a message's `sentAt` and id.
pub type ChatCursor = OrderedCursor;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[non_exhaustive]
pub enum ChatMessageStatus {
    Pending,
    Sent,
    Delivered,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[non_exhaustive]
pub struct StoredChatMessage {
    pub id: String,
    pub thread_id: String,
    pub author: PeerKey,
    pub sent_at: i64,
    pub text: String,
    pub content_type: String,
    /// for a message this identity wrote: how far it got. absent on a message received.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<ChatMessageStatus>,
}

impl StoredChatMessage {
    pub fn new(id: &str, thread_id: &str, author: PeerKey, sent_at: i64, text: &str) -> Self {
        Self {
            id: id.to_owned(),
            thread_id: thread_id.to_owned(),
            author,
            sent_at,
            text: text.to_owned(),
            content_type: CHAT_CONTENT_TYPE.to_owned(),
            status: None,
        }
    }

    fn cursor(&self) -> ChatCursor {
        ChatCursor {
            at: self.sent_at,
            id: self.id.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct ThreadSummary {
    pub id: String,
    /// everyone in the thread but this identity, in the order they joined.
    pub members: Vec<PeerKey>,
    pub created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_message: Option<StoredChatMessage>,
    /// the last message's time, or the thread's creation time when it has none.
    pub last_activity_at: i64,
    /// where this identity has read up to, on any of its devices.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_up_to: Option<ChatCursor>,
    /// messages from others after the read marker, counted up to `CHAT_UNREAD_SCAN`.
    pub unread: usize,
    /// whether this thread suppresses alerts on this identity's devices.
    pub muted: bool,
}

/// a page of history, newest first; `next` continues in the same direction and is absent at the end.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[non_exhaustive]
pub struct ChatPage {
    pub items: Vec<StoredChatMessage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next: Option<ChatCursor>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct PeerChatSnapshot {
    pub threads: Vec<ThreadSummary>,
    pub unread_total: usize,
    pub seal_status: SealStatus,
    /// each friend's sealed thread: ready, waiting for a device, catching up, classical only.
    pub sealed: Vec<SealedThread>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum SealStatus {
    #[default]
    Ready,
    Loading,
    Unavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum ChatErrorCode {
    Unavailable,
    NotFound,
    NotAFriend,
    Blocked,
    InvalidText,
    Failed,
    LimitReached,
}

impl ChatErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unavailable => "unavailable",
            Self::NotFound => "not_found",
            Self::NotAFriend => "not_a_friend",
            Self::Blocked => "blocked",
            Self::InvalidText => "invalid_text",
            Self::Failed => "failed",
            Self::LimitReached => "limit_reached",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{detail}")]
#[non_exhaustive]
pub struct ChatError {
    pub code: ChatErrorCode,
    pub detail: String,
    /// which limit refused the command, when `code` is `LimitReached`.
    pub limit: Option<LimitReached>,
}

impl ChatError {
    fn new(code: ChatErrorCode, detail: impl Into<String>) -> Self {
        Self {
            code,
            detail: detail.into(),
            limit: None,
        }
    }

    fn unavailable() -> Self {
        Self::new(
            ChatErrorCode::Unavailable,
            "chat sending needs a seal port, which is not configured",
        )
    }

    fn limited(limited: LimitReached) -> Self {
        Self {
            code: ChatErrorCode::LimitReached,
            detail: limited.to_string(),
            limit: Some(limited),
        }
    }

    fn not_found() -> Self {
        Self::new(ChatErrorCode::NotFound, "no such chat thread")
    }
}

impl From<PeerError> for ChatError {
    fn from(error: PeerError) -> Self {
        Self::new(ChatErrorCode::Failed, error.to_string())
    }
}

/// the events chat emits: a message stored (sent here or received), a delivery status that changed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "type")]
#[non_exhaustive]
pub enum ChatEvent {
    #[serde(rename = "chat.message")]
    Message { thread: String, message: String },
    #[serde(rename = "chat.status")]
    Status {
        thread: String,
        message: String,
        status: ChatMessageStatus,
    },
}

/// opaque bytes a seal produced; nothing in haruspex reads them but the matching open.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ciphertext(Vec<u8>);

impl Ciphertext {
    /// wraps a seal's output; only a `SealPort` implementation should call this.
    pub fn from_sealed(bytes: Vec<u8>) -> Self {
        Self(bytes)
    }

    pub fn as_bytes(&self) -> &[u8] {
        &self.0
    }
}

/// what a chat carrier moves: ciphertext and routing, never plaintext. `out` is the seal's handle
/// for the item, handed back to `SealPort::acked`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct ChatCarrierEnvelope {
    /// the identity the item is for.
    pub to: PeerKey,
    /// the device the item is for, as the seal names it.
    pub device: String,
    pub out: u64,
    pub sealed: Ciphertext,
}

impl ChatCarrierEnvelope {
    pub fn new(to: PeerKey, device: String, out: u64, sealed: Ciphertext) -> Self {
        Self {
            to,
            device,
            out,
            sealed,
        }
    }
}

/// how far a carrier got: handed to the device itself, or held for it (a relay).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum CarrierReceipt {
    Delivered,
    Held,
}

/// the only thing a carrier accepts; a plaintext value is not one. `Err` means not now (retried).
#[async_trait]
pub trait CiphertextCarrier: Send + Sync {
    async fn deliver(&self, envelope: &ChatCarrierEnvelope) -> Result<CarrierReceipt, String>;
}

/// a message a seal opened: the sender the seal authenticated and the content.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct OpenedChat {
    pub sender: PeerKey,
    pub content_type: String,
    pub body: Vec<u8>,
}

/// what opening one item gave: the chat messages in it, the items the seal answers with, and
/// whether the item is done with (processed or refused for good) so a relay may let it go.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct OpenedItem {
    pub chats: Vec<OpenedChat>,
    pub carry: Vec<ChatCarrierEnvelope>,
    pub taken: bool,
}

/// how a sealed thread with a friend stands, for the chat snapshot.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum SealedState {
    /// messages seal and leave.
    Ready,
    /// no device of the friend has handed out tickets yet: messages wait.
    WaitingForDevice,
    /// a commit was missed or a device is being added again: items wait until it catches up.
    CatchingUp,
}

/// the sealed thread with one friend.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct SealedThread {
    pub peer: PeerKey,
    pub state: SealedState,
    /// the devices in the thread, as the seal names them.
    pub devices: Vec<String>,
    pub suite: String,
    /// the thread runs on a suite older than this device's current one (a downgrade).
    pub classical_only: bool,
}

/// the seam between the chat facade and the sealed-thread manager: plaintext goes only into
/// `seal` and comes only out of `open`. there is no plaintext implementation of any kind; without
/// a seal, `open` and `send` answer `unavailable`. the defaulted methods are the ticket exchange
/// and the manager's clock, which a seal without tickets does not have.
#[async_trait]
pub trait SealPort: Send + Sync {
    /// seals `body` for every device of `to`. `Err` when it cannot yet (no tickets); retried.
    async fn seal(
        &self,
        to: &PeerKey,
        content_type: &str,
        body: &[u8],
        now: UnixMillis,
    ) -> Result<Vec<ChatCarrierEnvelope>, String>;
    /// a carrier's outcome for item `out`; answers the items that waited on it.
    async fn acked(
        &self,
        out: u64,
        receipt: Result<CarrierReceipt, String>,
        now: UnixMillis,
    ) -> Vec<ChatCarrierEnvelope>;
    /// opens one item; no chats when it is not (yet) readable, a duplicate, or not for this device.
    async fn open(&self, sealed: &Ciphertext, now: UnixMillis) -> OpenedItem;
    /// this device's ticket bundles to offer a peer, as json.
    async fn offer(&self, _now: UnixMillis) -> Vec<serde_json::Value> {
        Vec::new()
    }
    /// `identity`'s active devices and the bundles that passed the carrier check; answers the
    /// items the change makes (a device added or removed).
    async fn learn(
        &self,
        _identity: &PeerKey,
        _devices: &[PeerKey],
        _bundles: Vec<serde_json::Value>,
        _now: UnixMillis,
    ) -> Vec<ChatCarrierEnvelope> {
        Vec::new()
    }
    /// the devices among `devices` this seal holds no tickets of.
    async fn lacking(&self, _devices: &[PeerKey]) -> Vec<PeerKey> {
        Vec::new()
    }
    /// the manager's clock work (rotation, refill, expiry, retries); answers items to carry.
    async fn tick(&self, _now: UnixMillis) -> Vec<ChatCarrierEnvelope> {
        Vec::new()
    }
    /// the sealed threads, one per friend.
    async fn threads(&self) -> Vec<SealedThread> {
        Vec::new()
    }
}

/// what a peer needs to chat: the seal, and the carrier that moves its ciphertext. without a
/// carrier, items leave by the peer's own wire (with the `seal` feature); otherwise messages
/// wait in the outbox.
#[derive(Clone)]
#[non_exhaustive]
pub struct PeerChatOptions {
    pub seal: Arc<dyn SealPort>,
    pub carrier: Option<Arc<dyn CiphertextCarrier>>,
}

impl PeerChatOptions {
    pub fn new(seal: Arc<dyn SealPort>, carrier: Option<Arc<dyn CiphertextCarrier>>) -> Self {
        Self { seal, carrier }
    }
}

pub type ChatListener = Arc<dyn Fn(ChatEvent) + Send + Sync>;

#[derive(Default)]
pub(super) struct ChatState {
    listeners: Arc<Mutex<BTreeMap<u64, ChatListener>>>,
    next: AtomicU64,
}

impl Context {
    fn chat_emit(&self, event: ChatEvent) {
        let listeners: Vec<_> = self
            .chat
            .listeners
            .lock()
            .unwrap()
            .values()
            .cloned()
            .collect();
        for listener in listeners {
            let _ = catch_unwind(AssertUnwindSafe(|| listener(event.clone())));
        }
    }
}

/// `peer.chat`: threads, history, read markers, and sealed send and receive.
pub struct PeerChat<'a>(&'a Arc<Context>);

impl PeerCore {
    pub fn chat(&self) -> PeerChat<'_> {
        PeerChat(&self.inner)
    }
}

async fn summaries(
    ctx: &Context,
    tx: &mut dyn SocialTransaction,
    reads: &HashMap<String, OrderedCursor>,
    mutes: &HashMap<String, bool>,
) -> Result<Vec<ThreadSummary>, PeerError> {
    let mut threads = Vec::new();
    for body in list_threads(tx).await? {
        let id = body.thread_id;
        let newest = OrderedPage::Before {
            cursor: None,
            limit: 1,
        };
        let last_message = page_messages(tx, &id, &newest).await?.pop();
        let read_up_to = reads.get(&id).cloned();
        let after = match read_up_to.clone() {
            Some(cursor) => OrderedPage::After {
                cursor,
                limit: CHAT_UNREAD_SCAN,
            },
            None => OrderedPage::Before {
                cursor: None,
                limit: CHAT_UNREAD_SCAN,
            },
        };
        let unread = page_messages(tx, &id, &after).await?;
        threads.push(ThreadSummary {
            members: body
                .members
                .into_iter()
                .filter(|key| key != ctx.key())
                .collect(),
            created_at: body.created_at,
            last_activity_at: last_message.as_ref().map_or(body.created_at, |m| m.sent_at),
            unread: unread.iter().filter(|m| m.author != *ctx.key()).count(),
            muted: mutes.get(&id).copied().unwrap_or(false),
            last_message,
            read_up_to,
            id,
        });
    }
    Ok(threads)
}

/// reads `thread`'s messages in a throwaway transaction; `None` when the thread is unknown.
async fn read_page(
    ctx: &Context,
    thread: &str,
    page: Option<&OrderedPage>,
) -> Result<Option<Vec<StoredChatMessage>>, PeerError> {
    let mut tx = ctx.options.store.begin().await?;
    let found = match load_thread(tx.as_mut(), thread).await {
        Ok(Some(_)) => match page {
            Some(page) => page_messages(tx.as_mut(), thread, page).await.map(Some),
            None => Ok(Some(Vec::new())),
        },
        Ok(None) => Ok(None),
        Err(error) => Err(error),
    };
    tx.rollback().await;
    found
}

async fn known_thread(ctx: &Context, thread: &str) -> Result<(), ChatError> {
    match read_page(ctx, thread, None).await? {
        Some(_) => Ok(()),
        None => Err(ChatError::not_found()),
    }
}

impl Context {
    pub(super) async fn mark_viewed_thread(&self, thread: &str) -> Result<(), PeerError> {
        let page = OrderedPage::Before {
            cursor: None,
            limit: 1,
        };
        if let Some(message) = read_page(self, thread, Some(&page))
            .await?
            .and_then(|items| items.into_iter().next())
        {
            if let Some(row) = self.write_chat_read(thread, &message.cursor()).await? {
                self.queue_sync(vec![row]);
                self.changed();
            }
        }
        Ok(())
    }
}

impl PeerChat<'_> {
    /// every thread, the most recent activity first, at most `chatThreads` of them.
    pub async fn threads(&self) -> Result<Vec<ThreadSummary>, ChatError> {
        let ctx = self.0;
        let reads = ctx.chat_reads().await?;
        let mutes = ctx.chat_mutes().await?;
        let mut tx = ctx.options.store.begin().await.map_err(PeerError::from)?;
        let found = summaries(ctx, tx.as_mut(), &reads, &mutes).await;
        tx.rollback().await;
        let mut threads = found?;
        threads.sort_by(|a, b| (b.last_activity_at, &a.id).cmp(&(a.last_activity_at, &b.id)));
        threads.truncate(ctx.options.limits.get(SocialLimitName::ChatThreads));
        Ok(threads)
    }

    /// one page of a thread's history, newest first; an unknown thread has an empty history.
    pub async fn messages(&self, thread: &str, page: OrderedPage) -> Result<ChatPage, ChatError> {
        let size = page.limit().clamp(1, ORDERED_PAGE_MAX);
        let (page, forward) = match page {
            OrderedPage::Before { cursor, .. } => (
                OrderedPage::Before {
                    cursor,
                    limit: size,
                },
                false,
            ),
            OrderedPage::After { cursor, .. } => (
                OrderedPage::After {
                    cursor,
                    limit: size,
                },
                true,
            ),
        };
        let Some(items) = read_page(self.0, thread, Some(&page)).await? else {
            return Ok(ChatPage::default());
        };
        // `next` continues the walk: past the oldest item going back, past the newest going forward.
        let edge = if forward { items.first() } else { items.last() };
        Ok(ChatPage {
            next: edge
                .filter(|_| items.len() == size)
                .map(StoredChatMessage::cursor),
            items,
        })
    }

    /// moves the read marker forward to `up_to`; an older cursor changes nothing.
    pub async fn mark_read(&self, thread: &str, up_to: &ChatCursor) -> Result<(), ChatError> {
        let ctx = self.0;
        known_thread(ctx, thread).await?;
        if !(1..=128).contains(&up_to.id.chars().count()) || up_to.at < 0 {
            return Err(ChatError::new(
                ChatErrorCode::NotFound,
                "the read marker is not a message cursor",
            ));
        }
        if let Some(row) = ctx.write_chat_read(thread, up_to).await? {
            ctx.changed();
            ctx.queue_sync(vec![row]);
        }
        Ok(())
    }

    /// changes whether this thread alerts; the setting syncs to sibling devices.
    pub async fn mute(&self, thread: &str, on: bool) -> Result<(), ChatError> {
        known_thread(self.0, thread).await?;
        self.0.write_chat_mute(thread, on).await?;
        Ok(())
    }

    /// the thread with this friend, made if there is none; `unavailable` without a seal.
    pub async fn open(&self, friend: &PeerKey) -> Result<String, ChatError> {
        let ctx = self.0;
        friend_check(ctx, friend).await?;
        if ctx.options.chat.is_none() {
            return Err(ChatError::unavailable());
        }
        send::thread_with(ctx, friend).await
    }

    /// stores the message as pending and answers its id without waiting for delivery. the outbox
    /// seals it and gives it to the carrier; an unreachable friend is not an error.
    pub async fn send(&self, thread: &str, text: &str) -> Result<String, ChatError> {
        known_thread(self.0, thread).await?;
        if text.trim().is_empty() {
            return Err(ChatError::new(
                ChatErrorCode::InvalidText,
                "a chat message needs text",
            ));
        }
        let length = text.chars().count();
        let max = self.0.options.limits.get(SocialLimitName::ChatText);
        if length > max {
            return Err(ChatError::limited(LimitReached {
                limit: SocialLimitName::ChatText,
                max,
                current: length,
            }));
        }
        if self.0.options.chat.is_none() {
            return Err(ChatError::unavailable());
        }
        send::send(self.0, thread, text).await
    }

    /// a sealed item from the wire (a carrier or a relay hand-off calls this): opened by the seal,
    /// stored when it is a chat message from a friend, dropped otherwise.
    pub async fn receive(&self, sealed: &Ciphertext) -> Result<(), ChatError> {
        send::receive(self.0, sealed).await.map(drop)
    }

    /// seals chat content the harness wrote and carries it like any other item.
    #[cfg(all(feature = "test-utils", feature = "seal"))]
    pub(crate) async fn send_content(&self, to: &PeerKey, body: &[u8]) -> Result<(), String> {
        super::sealed::send_content(self.0, to, CHAT_CONTENT_TYPE, body).await
    }

    /// a handle that receives for this peer while it is open; carriers keep it instead of the core.
    pub fn receiver(&self) -> ChatReceiver {
        ChatReceiver(Arc::downgrade(self.0))
    }

    pub fn subscribe(&self, listener: ChatListener) -> Cancel {
        let id = self.0.chat.next.fetch_add(1, Relaxed);
        self.0.chat.listeners.lock().unwrap().insert(id, listener);
        let listeners = Arc::downgrade(&self.0.chat.listeners);
        Cancel::new(move || {
            if let Some(listeners) = listeners.upgrade() {
                listeners.lock().unwrap().remove(&id);
            }
        })
    }
}

/// receives sealed chat items for a peer without keeping it open.
#[derive(Clone)]
pub struct ChatReceiver(Weak<Context>);

impl ChatReceiver {
    pub async fn receive(&self, sealed: &Ciphertext) -> Result<(), ChatError> {
        let ctx = self.0.upgrade().ok_or_else(ChatError::unavailable)?;
        send::receive(&ctx, sealed).await.map(drop)
    }
}

async fn friend_check(ctx: &Context, friend: &PeerKey) -> Result<(), ChatError> {
    let social = ctx.read(ctx.scope([friend])).await?;
    match live_edge(&social, friend) {
        Some(edge) if edge.status == crate::friend::FriendStatus::Blocked => Err(ChatError::new(
            ChatErrorCode::Blocked,
            "this peer is blocked",
        )),
        Some(edge) if is_friend(edge) => Ok(()),
        _ => Err(ChatError::new(
            ChatErrorCode::NotAFriend,
            "chat opens only with a friend",
        )),
    }
}

/// records `failed` (and emits `chat.status`) when the outbox gives up on a chat message.
pub(super) fn watch(core: &PeerCore) {
    let ctx = Arc::downgrade(&core.inner);
    let _ = core.outbox().subscribe(Arc::new(move |changed| {
        let item = changed.item;
        if item.kind != send::CHAT_OUTBOX || item.status != OutboxStatus::Failed {
            return;
        }
        let (Some(ctx), Some((_, thread))) = (ctx.upgrade(), send::outbox_ref(&item)) else {
            return;
        };
        let thread = thread.to_owned();
        let task = Arc::clone(&ctx);
        ctx.tasks.lock().unwrap().spawn_on(
            async move {
                let failed = ChatMessageStatus::Failed;
                if let Err(error) = send::set_status(&task, &thread, &item.id, failed).await {
                    task.finding("chat_status_failed", error);
                }
            },
            &ctx.runtime,
        );
    }));
}

pub(super) async fn snapshot(core: &PeerCore) -> Result<PeerChatSnapshot, PeerError> {
    let threads = core
        .chat()
        .threads()
        .await
        .map_err(|_| PeerError::Invalid("chat threads could not be read"))?;
    Ok(PeerChatSnapshot {
        unread_total: threads.iter().map(|thread| thread.unread).sum(),
        seal_status: if core.inner.options.chat.is_some() {
            SealStatus::Ready
        } else {
            SealStatus::Unavailable
        },
        sealed: match core.inner.options.chat.as_ref() {
            Some(chat) => chat.seal.threads().await,
            None => Vec::new(),
        },
        threads,
    })
}
