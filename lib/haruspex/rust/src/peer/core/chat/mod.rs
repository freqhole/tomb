//! the chat facade: one thread model for any member count, history read a page at a time, read
//! markers synced between an identity's devices. every message travels sealed: `send` stores it
//! and queues it in the generic outbox, whose `chat-message` kind seals it through the `SealPort`
//! and hands only ciphertext to the `CiphertextCarrier`; `receive` opens through the same port.
//! without a seal (`PeerOptions::chat`), `open` and `send` answer `unavailable` and nothing is
//! stored or sent: there is no plaintext path. remove with this directory, the `chat` lines in
//! `core/mod.rs`, and the bridge `chat_*` methods.

macro_rules! in_tx {
    ($ctx:expr, |$tx:ident| $work:expr) => {{
        let mut guard = $ctx
            .options
            .store
            .begin()
            .await
            .map_err(crate::peer::core::PeerError::from)?;
        let result = {
            let $tx = guard.as_mut();
            async { $work }.await
        };
        match result {
            Ok(value) => {
                guard
                    .commit()
                    .await
                    .map_err(crate::peer::core::PeerError::from)?;
                Ok(value)
            }
            Err(error) => {
                guard.rollback().await;
                Err(error)
            }
        }
    }};
}

mod apply;
mod backlog;
mod content;
mod history;
mod reaction;
mod receive;
mod records;
#[cfg(feature = "seal")]
mod seal;
mod send;
#[cfg(test)]
mod tests;

use std::{
    collections::BTreeMap,
    panic::{catch_unwind, AssertUnwindSafe},
    sync::{
        atomic::{AtomicU64, Ordering::Relaxed},
        Arc, Mutex, Weak,
    },
};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use zod_gen_derive::ZodSchema;

use crate::peer::core::outbox::OutboxItem;
use crate::{
    identity::PeerKey,
    social::{LimitReached, OrderedCursor, SocialLimitName, UnixMillis},
};

use super::{
    limits::{is_friend, live_edge},
    Cancel, Context, PeerCore, PeerError,
};
pub(super) use backlog::expire;
#[cfg(feature = "world")]
pub(crate) use content::id as chat_id;
pub(crate) use content::pair_thread;
pub use history::{ChatReaction, ChatReply, ChatReplyState, ChatSendInput};
pub(super) use receive::receive;
#[cfg(feature = "seal")]
pub(super) use receive::settle;
#[cfg(any(test, feature = "world"))]
pub(crate) use records::write_chat_history;
#[cfg(any(test, feature = "world", feature = "backup"))]
pub(crate) use records::ThreadRecord;
#[cfg(feature = "backup")]
pub(super) use records::{export_messages, import_conversation, list_threads};
#[cfg(feature = "seal")]
pub use seal::ManagedSeal;
#[cfg(feature = "seal")]
pub(super) use seal::{unframe, wire_item};
#[cfg(feature = "seal")]
pub(super) use send::carry_all;
#[cfg(feature = "backup")]
pub(super) use send::discard_queued;
pub(super) use send::{watch, ChatOutbox, CHAT_OUTBOX};

pub const CHAT_CONTENT_TYPE: &str = "haruspex:chat";
/// a quiet local line about the friendship (`ended` or `again`); never sent, edited or exported.
pub const FRIENDSHIP_CONTENT_TYPE: &str = "haruspex:friendship";
/// how many messages after the read marker are looked at to count unread ones.
pub const CHAT_UNREAD_SCAN: usize = 100;

/// a position in a thread's history: a message's `sentAt` and id.
pub type ChatCursor = OrderedCursor;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[non_exhaustive]
pub enum ChatMessageStatus {
    #[serde(rename = "pending")]
    Pending,
    #[serde(rename = "sent")]
    Sent,
    #[serde(rename = "delivered")]
    Delivered,
    #[serde(rename = "read")]
    Read,
    #[serde(rename = "failed")]
    Failed,
    /// queued for a restored friend who dropped before confirming; never sent.
    #[serde(rename = "discarded")]
    Discarded,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[non_exhaustive]
pub enum ChatDeleteScope {
    #[serde(rename = "everyone")]
    Everyone,
    #[serde(rename = "me")]
    Me,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[serde(deny_unknown_fields)]
#[non_exhaustive]
pub struct ChatDeletion {
    pub at: i64,
    pub scope: ChatDeleteScope,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[serde(deny_unknown_fields)]
#[non_exhaustive]
pub struct ChatEdited {
    pub at: i64,
    pub count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[serde(deny_unknown_fields)]
#[non_exhaustive]
pub struct StoredChatMessage {
    pub id: String,
    #[serde(rename = "threadId")]
    pub thread_id: String,
    pub author: PeerKey,
    #[serde(rename = "sentAt")]
    pub sent_at: i64,
    pub text: String,
    #[serde(rename = "contentType")]
    pub content_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply: Option<ChatReply>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reactions: Vec<ChatReaction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ext: Option<crate::record::Ext>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edited: Option<ChatEdited>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted: Option<ChatDeletion>,
    /// for a message this identity wrote: how far it got. absent on a message received.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<ChatMessageStatus>,
    /// for a message this identity wrote that is `sent` but not delivered: the ids of the apps
    /// whose relay holds it for the recipient. empty once the recipient has it.
    #[serde(rename = "heldBy", default, skip_serializing_if = "Vec::is_empty")]
    pub held_by: Vec<String>,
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
            reply: None,
            reactions: Vec::new(),
            ext: None,
            edited: None,
            deleted: None,
            status: None,
            held_by: Vec::new(),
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
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, ZodSchema)]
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

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, ZodSchema)]
#[non_exhaustive]
pub enum SealStatus {
    #[default]
    #[serde(rename = "ready")]
    Ready,
    #[serde(rename = "loading")]
    Loading,
    #[serde(rename = "unavailable")]
    Unavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum ChatErrorCode {
    Unavailable,
    NotFound,
    StaleThread,
    NotAFriend,
    Blocked,
    InvalidText,
    InvalidReaction,
    Failed,
    LimitReached,
}

impl ChatErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unavailable => "unavailable",
            Self::NotFound => "not_found",
            Self::StaleThread => "stale_thread",
            Self::NotAFriend => "not_a_friend",
            Self::Blocked => "blocked",
            Self::InvalidText => "invalid_text",
            Self::InvalidReaction => "invalid_reaction",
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
    #[serde(rename = "chat.changed")]
    Changed { thread: String, message: String },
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

/// how far a carrier got: handed to the device itself, or held for it by relays (the ids of the
/// apps whose relay acked, possibly none when the carrier does not know them).
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum CarrierReceipt {
    Delivered,
    Held(Vec<String>),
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
    /// the other identity in the authenticated pair, even when the sender is a sibling.
    pub peer: PeerKey,
    pub content_type: String,
    pub body: Vec<u8>,
}

impl OpenedChat {
    pub fn new(sender: PeerKey, peer: PeerKey, content_type: String, body: Vec<u8>) -> Self {
        Self {
            sender,
            peer,
            content_type,
            body,
        }
    }
}

/// what a seal call gave: the chat messages it opened (an item kept earlier may become readable
/// with a later item or a device change) and the items the seal answers with.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct SealOutput {
    pub chats: Vec<OpenedChat>,
    pub carry: Vec<ChatCarrierEnvelope>,
}

impl SealOutput {
    pub fn new(chats: Vec<OpenedChat>, carry: Vec<ChatCarrierEnvelope>) -> Self {
        Self { chats, carry }
    }
}

/// what opening one item gave (as a `SealOutput`), and whether the device has it for good:
/// processed, refused for good, or durably kept to open later. a taken item is acknowledged, so
/// a relay or sender lets it go.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct OpenedItem {
    pub chats: Vec<OpenedChat>,
    pub carry: Vec<ChatCarrierEnvelope>,
    pub taken: bool,
}

/// how a sealed thread with a friend stands, for the chat snapshot.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ZodSchema)]
#[non_exhaustive]
pub enum SealedState {
    /// messages seal and leave.
    #[serde(rename = "ready")]
    Ready,
    /// no device of the friend has handed out tickets yet: messages wait.
    #[serde(rename = "waiting_for_device")]
    WaitingForDevice,
    /// a commit was missed or a device is being added again: items wait until it catches up.
    #[serde(rename = "catching_up")]
    CatchingUp,
    /// the thread was archived after its peer removed this identity or its devices.
    #[serde(rename = "removed")]
    Removed,
    /// the thread uses a suite this build no longer supports.
    #[serde(rename = "unsupported_suite")]
    UnsupportedSuite,
}

/// the sealed thread with one friend.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ZodSchema)]
#[non_exhaustive]
pub struct SealedThread {
    pub peer: PeerKey,
    pub state: SealedState,
    /// the devices in the thread, as the seal names them.
    pub devices: Vec<String>,
    pub suite: String,
    /// the thread runs on a suite older than this device's current one (a downgrade).
    #[serde(rename = "classicalOnly")]
    pub classical_only: bool,
}

/// the seam between the chat facade and the sealed-thread manager: plaintext goes only into
/// `seal` and comes only out of a `SealOutput` (`open`, `learn`, `tick`). there is no plaintext
/// implementation of any kind; without a seal, `open` and `send` answer `unavailable`. the
/// defaulted methods are the ticket exchange and the manager's clock, which a seal without
/// tickets does not have.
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
    /// an item kept to open later is taken once its keeping is stored, and its chats come out of
    /// a later call, once.
    async fn open(&self, sealed: &Ciphertext, now: UnixMillis) -> OpenedItem;
    /// this device's ticket bundles to offer the peer device `to`, as json: its own tickets,
    /// never another device's.
    async fn offer(&self, _to: &PeerKey, _now: UnixMillis) -> Vec<serde_json::Value> {
        Vec::new()
    }
    /// `identity`'s active devices and the bundles that passed the carrier check; answers the
    /// items the change makes (a device added or removed) and the kept items it made readable.
    async fn learn(
        &self,
        _identity: &PeerKey,
        _devices: &[PeerKey],
        _bundles: Vec<serde_json::Value>,
        _now: UnixMillis,
    ) -> SealOutput {
        SealOutput::default()
    }
    /// the devices among `devices` this seal holds no tickets of, or has not yet offered the
    /// threads it asks to be added to again (R5).
    async fn lacking(&self, _devices: &[PeerKey]) -> Vec<PeerKey> {
        Vec::new()
    }
    /// the manager's clock work (rotation, refill, expiry, retries); answers items to carry.
    async fn tick(&self, _now: UnixMillis) -> SealOutput {
        SealOutput::default()
    }
    /// the sealed threads, one per friend.
    async fn threads(&self) -> Vec<SealedThread> {
        Vec::new()
    }
    /// the stored bytes of this device's sealed state; `None` when the seal does not measure it.
    async fn stored_bytes(&self) -> Result<Option<u64>, String> {
        Ok(None)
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
    expiry: backlog::Expiry,
    mutation: tokio::sync::Mutex<()>,
    #[cfg(feature = "seal")]
    pub(super) ticket_exchanges: super::sealed::TicketExchanges,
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

impl PeerChat<'_> {
    /// the thread with this friend, made if there is none; `unavailable` without a seal.
    pub async fn open(&self, friend: &PeerKey) -> Result<String, ChatError> {
        let ctx = self.0;
        friend_or_waiting(ctx, friend).await?;
        if ctx.options.chat.is_none() {
            return Err(ChatError::unavailable());
        }
        send::thread_with(ctx, friend).await
    }

    /// a sealed item from the wire (a carrier or a relay hand-off calls this): opened by the seal,
    /// stored when it is a chat message from a friend, dropped otherwise.
    pub async fn receive(&self, sealed: &Ciphertext) -> Result<(), ChatError> {
        receive(self.0, sealed).await.map(drop)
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
        receive(&ctx, sealed).await.map(drop)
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

/// `friend_check`, also admitting a restored friend still waiting to confirm, whose chat only queues.
async fn friend_or_waiting(ctx: &Context, friend: &PeerKey) -> Result<(), ChatError> {
    match friend_check(ctx, friend).await {
        Err(error) if error.code == ChatErrorCode::NotAFriend => {
            if send::waiting_friend(ctx, friend).await? {
                Ok(())
            } else {
                Err(error)
            }
        }
        result => result,
    }
}

impl PeerChat<'_> {
    /// edits this identity's message, up to ten revisions.
    pub async fn edit(&self, thread: &str, message: &str, text: &str) -> Result<(), ChatError> {
        mutate(self.0, thread, message, Mutation::Edit(text.to_owned())).await
    }

    /// deletes this identity's message for everyone.
    pub async fn remove(&self, thread: &str, message: &str) -> Result<(), ChatError> {
        mutate(self.0, thread, message, Mutation::Remove).await
    }

    /// hides a message on this device only; this never enters the outbox.
    pub async fn hide(&self, thread: &str, message: &str) -> Result<(), ChatError> {
        let ctx = self.0;
        history::known_thread(ctx, thread).await?;
        if !content::hex_id(message) {
            return Err(ChatError::new(
                ChatErrorCode::NotFound,
                "no such chat message",
            ));
        }
        let now = ctx.options.clock.now();
        let _guard = ctx.chat.mutation.lock().await;
        let changed = in_tx!(ctx, |tx| {
            let Some(mut record) = records::find_record(tx, thread, message).await? else {
                return Err(ChatError::new(
                    ChatErrorCode::NotFound,
                    "no such chat message",
                ));
            };
            if !record.hide(now) {
                return Ok(false);
            }
            let _ = records::clear_marks(tx, message, now).await?;
            let _ = backlog::discard_target(tx, thread, message, now).await?;
            if !records::replace_message(tx, &record).await? {
                return Err(PeerError::Invalid("chat message disappeared while hiding").into());
            }
            Ok(true)
        })?;
        if changed {
            ctx.chat_emit(ChatEvent::Changed {
                thread: thread.to_owned(),
                message: message.to_owned(),
            });
            ctx.changed();
        }
        Ok(())
    }
}

enum Mutation {
    Edit(String),
    Remove,
}

async fn mutate(
    ctx: &Arc<Context>,
    thread: &str,
    message: &str,
    mutation: Mutation,
) -> Result<(), ChatError> {
    history::known_thread(ctx, thread).await?;
    if !content::hex_id(message) {
        return Err(ChatError::new(
            ChatErrorCode::NotFound,
            "no such chat message",
        ));
    }
    if let Mutation::Edit(text) = &mutation {
        if text.trim().is_empty() {
            return Err(ChatError::new(
                ChatErrorCode::InvalidText,
                "a chat message needs text",
            ));
        }
        let length = text.chars().count();
        let max = ctx.options.limits.get(SocialLimitName::ChatText);
        if length > max {
            return Err(ChatError::limited(LimitReached {
                limit: SocialLimitName::ChatText,
                max,
                current: length,
            }));
        }
    }
    if ctx.options.chat.is_none() {
        return Err(ChatError::unavailable());
    }

    let thread_record = in_tx!(ctx, |tx| records::load_thread(tx, thread).await)?
        .ok_or_else(ChatError::not_found)?;
    let friend = thread_record
        .pair_peer(ctx.key())
        .ok_or_else(ChatError::not_found)?
        .clone();
    if content::pair_thread(ctx.key(), &friend)? != thread {
        return Err(ChatError::not_found());
    }
    friend_or_waiting(ctx, &friend).await?;

    let existing = in_tx!(ctx, |tx| records::find_record(tx, thread, message).await)?
        .ok_or_else(|| ChatError::new(ChatErrorCode::NotFound, "no such chat message"))?;
    validate(&existing, ctx, &mutation)?;
    if matches!(&mutation, Mutation::Edit(text) if existing.message.text == *text)
        || matches!((&mutation, &existing.message.deleted), (Mutation::Remove, Some(deleted)) if deleted.scope == ChatDeleteScope::Everyone)
    {
        return Ok(());
    }

    ctx.outbox_start().await?;
    let _guard = ctx.chat.mutation.lock().await;
    let active = ctx.outbox_active(send::CHAT_OUTBOX).await?;
    let now = ctx.options.clock.now();
    let seed = ctx.options.ids.next("chat-message");
    let nonce = content::id(ctx.options.signer.key(), &seed)?;
    let item: Option<OutboxItem> = in_tx!(ctx, |tx| {
        let Some(mut record) = records::find_record(tx, thread, message).await? else {
            return Err(ChatError::new(
                ChatErrorCode::NotFound,
                "no such chat message",
            ));
        };
        validate(&record, ctx, &mutation)?;
        let mut replace = None;
        let mut pending_revision = None;
        for item in active.iter().filter(|item| item.target == friend) {
            let Some((
                row,
                Some(records::OutBody::Plain {
                    conversation,
                    content: pending,
                }),
            )) = records::load_out(tx, &item.id).await?
            else {
                continue;
            };
            let revision = match (conversation == thread, pending.kind) {
                (true, content::Kind::Edit { of, rev, .. }) if of == record.nonce => Some(rev),
                _ => None,
            };
            if let Some(revision) = revision {
                replace = Some((item.clone(), row));
                pending_revision = Some(revision);
                break;
            }
        }
        let content = match &mutation {
            Mutation::Edit(text) => {
                if record.message.text == *text {
                    return Ok(None);
                }
                let revision = match pending_revision {
                    Some(revision)
                        if record
                            .edit
                            .as_ref()
                            .is_some_and(|edit| edit.rev == revision) =>
                    {
                        revision
                    }
                    Some(_) => {
                        return Err(PeerError::Invalid(
                            "unsealed chat edit does not match local revision",
                        )
                        .into());
                    }
                    None => record
                        .edit
                        .as_ref()
                        .map_or(Some(1), |edit| edit.rev.checked_add(1))
                        .filter(|revision| *revision <= content::CHAT_EDIT_MAX)
                        .ok_or_else(|| {
                            ChatError::new(
                                ChatErrorCode::LimitReached,
                                "chat message reached the edit revision limit",
                            )
                        })?,
                };
                let at = record
                    .edit
                    .as_ref()
                    .map_or(now.get(), |edit| edit.at.saturating_add(1).max(now.get()));
                UnixMillis::new(at).map_err(PeerError::Invalid)?;
                content::ChatContent::edit(nonce, at, &record.nonce, revision, text)
            }
            Mutation::Remove => {
                if record
                    .message
                    .deleted
                    .as_ref()
                    .is_some_and(|deleted| deleted.scope == ChatDeleteScope::Everyone)
                {
                    return Ok(None);
                }
                content::ChatContent::delete(nonce, now.get(), &record.nonce)
            }
        };
        if matches!(&mutation, Mutation::Edit(_)) && replace.is_some() {
            record.edit = None;
        }
        if !receive::apply_mutation(tx, &mut record, ctx.key(), &content, now).await? {
            return Err(PeerError::Invalid("chat mutation was not applied").into());
        }
        if !records::replace_message(tx, &record).await? {
            return Err(PeerError::Invalid("chat message disappeared during mutation").into());
        }
        let item = send::queue_event(ctx, tx, thread, &friend, content, &active, replace).await?;
        Ok(Some(item))
    })?;
    if let Some(item) = item {
        ctx.chat_emit(ChatEvent::Changed {
            thread: thread.to_owned(),
            message: message.to_owned(),
        });
        ctx.changed();
        send::schedule_event(ctx, item);
    }
    Ok(())
}

fn validate(
    record: &records::ChatHistoryEntry,
    ctx: &Context,
    mutation: &Mutation,
) -> Result<(), ChatError> {
    if record.message.author != *ctx.key()
        || record.message.content_type != CHAT_CONTENT_TYPE
        || record.message.deleted.as_ref().is_some_and(|deleted| {
            deleted.scope == ChatDeleteScope::Me || matches!(mutation, Mutation::Edit(_))
        })
    {
        return Err(ChatError::new(
            ChatErrorCode::NotFound,
            "no such chat message",
        ));
    }
    Ok(())
}
