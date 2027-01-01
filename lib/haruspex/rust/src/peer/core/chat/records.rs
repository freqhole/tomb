//! chat history at rest: a thread is an owner-bound opaque social record, its messages are one
//! ordered stream (kind `chat_message`, stream = thread id), and the read marker is the synced
//! `chat_read` record. an own message's delivery status (`chat_marks`) and its sealed items
//! waiting to seal or to carry (`chat_out`) are opaque records keyed by message id.
//! none of these leave the device except the read marker, to siblings.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    identity::PeerKey,
    record::RecordLimits,
    social::{
        OpaqueSocialRecord, OrderedCursor, OrderedEntry, OrderedPage, RecordId, SocialLimitName,
        SocialStore, SocialStoreError, SocialTransaction, UnixMillis, MAX_GROUP_MEMBERS,
        ORDERED_PAGE_MAX,
    },
};

use super::{
    apply::ReactionRegister,
    content::{pair_thread, ChatContent, EditState, Reply, CHAT_EDIT_MAX, CHAT_EXT_MAX},
    ChatCarrierEnvelope, ChatCursor, ChatMessageStatus, ChatReplyState, Ciphertext,
    StoredChatMessage, CHAT_CONTENT_TYPE, FRIENDSHIP_CONTENT_TYPE,
};
use crate::peer::core::{groups, PeerError};

const THREAD_KIND: &str = "chat_thread";
const MESSAGE_KIND: &str = "chat_message";
const MARKS_KIND: &str = "chat_marks";
const OUT_KIND: &str = "chat_out";
// one carrier item per device, plus the seal's control items.
const OUT_LIMITS: RecordLimits = RecordLimits::new(16 * 1024 * 1024, 10);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ThreadRecord {
    pub(crate) thread_id: String,
    /// everyone in the thread, this identity included.
    pub(crate) members: Vec<PeerKey>,
    pub(crate) created_at: i64,
}

impl ThreadRecord {
    pub(super) fn pair_peer(&self, me: &PeerKey) -> Option<&PeerKey> {
        match self.members.as_slice() {
            [a, b] if a == me && b != me => Some(b),
            [a, b] if b == me && a != me => Some(a),
            _ => None,
        }
    }
}

fn chat_id(value: &str) -> bool {
    (1..=128).contains(&value.chars().count())
}

fn valid_thread(body: &ThreadRecord) -> bool {
    chat_id(&body.thread_id)
        && (1..=MAX_GROUP_MEMBERS).contains(&body.members.len())
        && UnixMillis::new(body.created_at).is_ok()
}

fn valid_message(message: &StoredChatMessage) -> bool {
    let line = message.content_type == FRIENDSHIP_CONTENT_TYPE;
    chat_id(&message.id)
        && chat_id(&message.thread_id)
        && UnixMillis::new(message.sent_at).is_ok()
        && message.text.chars().count() <= SocialLimitName::ChatText.bounds().1
        && (message.content_type == CHAT_CONTENT_TYPE || line)
        && (!line
            || (message.deleted.is_some() || matches!(message.text.as_str(), "ended" | "again"))
                && message.reply.is_none()
                && message.ext.is_none()
                && message.edited.is_none()
                && message.status.is_none())
        && message.edited.as_ref().is_none_or(|edited| {
            (1..=u32::from(CHAT_EDIT_MAX)).contains(&edited.count)
                && UnixMillis::new(edited.at).is_ok()
        })
        && message
            .deleted
            .as_ref()
            .is_none_or(|deleted| UnixMillis::new(deleted.at).is_ok())
        && message.deleted.as_ref().is_none_or(|_| {
            message.text.is_empty()
                && message.reply.is_none()
                && message.reactions.is_empty()
                && message.ext.is_none()
                && message.edited.is_none()
                && message.status.is_none()
        })
        && message.ext.as_ref().is_none_or(|ext| {
            ext.is_valid_with_limits(RecordLimits::new(
                CHAT_EXT_MAX,
                RecordLimits::DEFAULT.max_depth,
            ))
        })
}

pub(super) fn corrupt(id: &str, reason: &str) -> PeerError {
    SocialStoreError::CorruptRecord {
        record_id: id.to_owned(),
        reason: reason.to_owned(),
    }
    .into()
}

pub(in crate::peer::core) async fn list_threads(
    tx: &mut dyn SocialTransaction,
    me: &PeerKey,
) -> Result<Vec<ThreadRecord>, PeerError> {
    let mut threads = Vec::new();
    for row in tx.list_opaque(THREAD_KIND, RecordLimits::DEFAULT).await? {
        let body: ThreadRecord = serde_json::from_value(row.value)
            .ok()
            .filter(|body| valid_thread(body) && body.thread_id == row.id.as_str())
            .ok_or_else(|| corrupt(row.id.as_str(), "invalid chat thread record"))?;
        if row.deleted_at.is_some() {
            continue;
        }
        if let Some(peer) = body.pair_peer(me) {
            if pair_thread(me, peer)? != body.thread_id {
                continue;
            }
        }
        threads.push(body);
    }
    Ok(threads)
}

pub(super) async fn load_thread(
    tx: &mut dyn SocialTransaction,
    thread: &str,
) -> Result<Option<ThreadRecord>, PeerError> {
    Ok(load_thread_row(tx, thread).await?.map(|(body, _)| body))
}

pub(super) async fn load_thread_row(
    tx: &mut dyn SocialTransaction,
    thread: &str,
) -> Result<Option<(ThreadRecord, Value)>, PeerError> {
    let Some(id) = chat_id(thread)
        .then(|| RecordId::new(thread))
        .and_then(Result::ok)
    else {
        return Ok(None);
    };
    let Some(row) = tx
        .load_opaque(THREAD_KIND, &id, RecordLimits::DEFAULT)
        .await?
    else {
        return Ok(None);
    };
    if row.deleted_at.is_some() {
        return Ok(None);
    }
    ThreadRecord::deserialize(&row.value)
        .ok()
        .filter(|body| valid_thread(body) && body.thread_id == thread)
        .map(|body| Some((body, row.value)))
        .ok_or_else(|| corrupt(thread, "invalid chat thread record"))
}

pub(super) async fn page_messages(
    tx: &mut dyn SocialTransaction,
    thread: &str,
    page: &OrderedPage,
) -> Result<Vec<StoredChatMessage>, PeerError> {
    let mut messages = Vec::new();
    let read = recipient_read(tx, thread).await?;
    let mut cursor = page.clone();
    loop {
        let remaining = page.limit().saturating_sub(messages.len());
        if remaining == 0 {
            break;
        }
        match &mut cursor {
            OrderedPage::Before { limit, .. } | OrderedPage::After { limit, .. } => {
                *limit = remaining;
            }
        }
        let batch_limit = cursor.limit();
        let entries = tx.page_ordered(MESSAGE_KIND, thread, &cursor).await?;
        if entries.is_empty() {
            break;
        }
        let has_more = entries.len() == batch_limit;
        let boundary = match &cursor {
            OrderedPage::Before { .. } => entries.last().expect("non-empty batch"),
            OrderedPage::After { .. } => entries.first().expect("non-empty batch"),
        };
        let next = OrderedCursor {
            at: boundary.at,
            id: boundary.id.clone(),
        };
        for entry in entries {
            let record = read_record(entry, thread)?;
            let message = project_message(tx, record.message, read.as_ref()).await?;
            if message.content_type == FRIENDSHIP_CONTENT_TYPE && message.deleted.is_some() {
                // a cleared friendship line is not chat content and should not consume a page slot.
                continue;
            }
            messages.push(message);
        }
        if messages.len() == page.limit() || !has_more {
            break;
        }
        match &mut cursor {
            OrderedPage::Before { cursor, .. } => *cursor = Some(next),
            OrderedPage::After { cursor, .. } => *cursor = next,
        }
    }
    Ok(messages)
}

async fn project_message(
    tx: &mut dyn SocialTransaction,
    mut message: StoredChatMessage,
    read: Option<&ChatCursor>,
) -> Result<StoredChatMessage, PeerError> {
    if message.deleted.is_none() {
        let thread = &message.thread_id;
        if let Some((marks, _)) = load_marks(tx, &message.id).await? {
            if message.status.is_some() {
                if let Some(status) = marks.status {
                    message.status = Some(status);
                }
                if message.status == Some(ChatMessageStatus::Sent) {
                    message.held_by = marks.held_by;
                }
            }
            if let Some(registers) = marks.reactions.get(thread) {
                message.reactions = super::reaction::project(registers)?;
            }
        }
        if let Some(reply) = &mut message.reply {
            match find_record(tx, thread, &reply.to).await? {
                Some(parent) if parent.message.deleted.is_some() => {
                    reply.state = Some(ChatReplyState::Deleted);
                    reply.quote = None;
                }
                Some(_) => reply.state = Some(ChatReplyState::Held),
                None => {
                    reply.state = Some(ChatReplyState::Missing);
                    if let Some((marks, _)) = load_marks(tx, &reply.to).await? {
                        reply.quote = marks.quotes.get(&quote_key(thread, &message.id)).cloned();
                    }
                }
            }
        }
        if message.status.is_some()
            && read.is_some_and(|read| {
                super::apply::cursor_key(message.sent_at, &message.id)
                    <= super::apply::cursor_key(read.at, &read.id)
            })
        {
            message.status = Some(ChatMessageStatus::Read);
            message.held_by.clear();
        }
    }
    Ok(message)
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ChatHistoryEntry {
    pub(super) message: StoredChatMessage,
    pub(super) nonce: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) edit: Option<EditState>,
}

impl ChatHistoryEntry {
    pub(super) fn hide(&mut self, at: UnixMillis) -> bool {
        if !super::apply::hide(&mut self.message, at.get()) {
            return false;
        }
        self.edit = None;
        true
    }
}

fn valid_history(record: &ChatHistoryEntry) -> bool {
    valid_message(&record.message)
        && record.edit.as_ref().is_none_or(|edit| {
            (1..=CHAT_EDIT_MAX).contains(&edit.rev)
                && UnixMillis::new(edit.at).is_ok()
                && super::content::hex_id(&edit.nonce)
                && record.message.edited.as_ref().is_some_and(|summary| {
                    summary.at == edit.at && summary.count == u32::from(edit.rev)
                })
        })
        && (record.edit.is_some() == record.message.edited.is_some())
        && (record.message.deleted.is_none() || record.edit.is_none())
}

fn read_record(entry: OrderedEntry, thread: &str) -> Result<ChatHistoryEntry, PeerError> {
    serde_json::from_value::<ChatHistoryEntry>(entry.value)
        .ok()
        .filter(|record| {
            valid_history(record)
                && record.message.id == entry.id
                && record.message.sent_at == entry.at
                && record.message.thread_id == thread
        })
        .ok_or_else(|| corrupt(&entry.id, "invalid chat message record"))
}

pub(super) async fn find_record(
    tx: &mut dyn SocialTransaction,
    thread: &str,
    id: &str,
) -> Result<Option<ChatHistoryEntry>, PeerError> {
    latest_record(tx, thread, |record| record.message.id == id).await
}

pub(super) async fn latest_record(
    tx: &mut dyn SocialTransaction,
    thread: &str,
    matches: impl Fn(&ChatHistoryEntry) -> bool,
) -> Result<Option<ChatHistoryEntry>, PeerError> {
    let mut cursor = None;
    loop {
        let (entries, next) = history_batch(tx, thread, cursor).await?;
        for entry in entries {
            let record = read_record(entry, thread)?;
            if matches(&record) {
                return Ok(Some(record));
            }
        }
        if next.is_none() {
            return Ok(None);
        }
        cursor = next;
    }
}

async fn history_batch(
    tx: &mut dyn SocialTransaction,
    thread: &str,
    cursor: Option<ChatCursor>,
) -> Result<(Vec<OrderedEntry>, Option<ChatCursor>), PeerError> {
    let entries = tx
        .page_ordered(
            MESSAGE_KIND,
            thread,
            &OrderedPage::Before {
                cursor,
                limit: ORDERED_PAGE_MAX,
            },
        )
        .await?;
    let next = entries
        .last()
        .filter(|_| entries.len() == ORDERED_PAGE_MAX)
        .map(|entry| ChatCursor {
            at: entry.at,
            id: entry.id.clone(),
        });
    Ok((entries, next))
}

/// every stored message of `thread` for a backup file, oldest first. deletions stay as
/// tombstones; delivery status, extensions and reply quotes/states are dropped, and live
/// reactions come from the marks. each message takes one from `budget`, so the whole export
/// fails instead of truncating.
#[cfg(feature = "backup")]
pub(in crate::peer::core) async fn export_messages(
    tx: &mut dyn SocialTransaction,
    thread: &str,
    budget: &mut usize,
) -> Result<Vec<StoredChatMessage>, PeerError> {
    let mut messages = Vec::new();
    let mut cursor = None;
    loop {
        let (entries, next) = history_batch(tx, thread, cursor).await?;
        for entry in entries {
            *budget = budget.checked_sub(1).ok_or(PeerError::Invalid(
                "too many chat messages for a backup file",
            ))?;
            let mut message = read_record(entry, thread)?.message;
            if message.content_type != CHAT_CONTENT_TYPE {
                continue;
            }
            message.status = None;
            message.ext = None;
            if message.deleted.is_some() {
                message.reply = None;
                message.reactions.clear();
                message.edited = None;
            } else {
                if let Some((marks, _)) = load_marks(tx, &message.id).await? {
                    if let Some(registers) = marks.reactions.get(thread) {
                        message.reactions = super::reaction::project(registers)?;
                    }
                }
                if let Some(reply) = &mut message.reply {
                    reply.quote = None;
                    reply.state = None;
                }
            }
            messages.push(message);
        }
        if next.is_none() {
            break;
        }
        cursor = next;
    }
    messages.reverse();
    Ok(messages)
}

/// writes one conversation from a backup file when its thread is absent here or holds no
/// messages (tombstones count); false, writing nothing, when it is skipped: history is never
/// merged. each message is `(message, edit nonce)`, the nonce present when it was edited.
#[cfg(feature = "backup")]
pub(in crate::peer::core) async fn import_conversation(
    tx: &mut dyn SocialTransaction,
    me: &PeerKey,
    thread: &ThreadRecord,
    messages: &[(StoredChatMessage, Option<String>)],
) -> Result<bool, PeerError> {
    let id = RecordId::new(&thread.thread_id).map_err(PeerError::Invalid)?;
    let row = tx
        .load_opaque(THREAD_KIND, &id, RecordLimits::DEFAULT)
        .await?;
    let held = match &row {
        Some(row) if row.deleted_at.is_none() => load_thread(tx, &thread.thread_id).await?,
        _ => None,
    };
    let empty = tx
        .page_ordered(
            MESSAGE_KIND,
            &thread.thread_id,
            &OrderedPage::Before {
                cursor: None,
                limit: 1,
            },
        )
        .await?
        .is_empty();
    if !empty
        || (row.is_some() && held.is_none())
        || held.as_ref().is_some_and(|held| !held.members.contains(me))
        || !thread.members.contains(me)
    {
        return Ok(false);
    }
    if held.is_none() {
        put_thread(tx, thread).await?;
    }
    for (message, nonce) in messages {
        let edit = match (&message.edited, nonce) {
            (Some(edited), Some(nonce)) => Some(EditState {
                rev: u8::try_from(edited.count)
                    .map_err(|_| PeerError::Invalid("invalid chat message"))?,
                at: edited.at,
                nonce: nonce.clone(),
            }),
            (None, None) => None,
            _ => return Err(PeerError::Invalid("invalid chat message")),
        };
        let record = ChatHistoryEntry {
            message: message.clone(),
            nonce: message.id.clone(),
            edit,
        };
        put_record(tx, &record).await?;
    }
    Ok(true)
}

pub(super) async fn latest_visible(
    tx: &mut dyn SocialTransaction,
    thread: &str,
) -> Result<Option<StoredChatMessage>, PeerError> {
    match latest_record(tx, thread, |record| {
        record.message.deleted.is_none() && record.message.content_type == CHAT_CONTENT_TYPE
    })
    .await?
    {
        Some(record) => {
            let read = recipient_read(tx, thread).await?;
            project_message(tx, record.message, read.as_ref())
                .await
                .map(Some)
        }
        None => Ok(None),
    }
}

/// hides every message, or only those sent at or before `until`.
pub(in crate::peer::core) async fn clear_history(
    tx: &mut dyn SocialTransaction,
    thread: &str,
    now: UnixMillis,
    until: Option<i64>,
) -> Result<Vec<String>, PeerError> {
    let mut changed = Vec::new();
    let mut cursor = None;
    loop {
        let (entries, next) = history_batch(tx, thread, cursor).await?;
        for entry in entries {
            let mut record = read_record(entry, thread)?;
            if until.is_none_or(|until| record.message.sent_at <= until) && record.hide(now) {
                if !replace_message(tx, &record).await? {
                    return Err(PeerError::Invalid("chat message disappeared during clear"));
                }
                changed.push(record.message.id);
            }
        }
        if next.is_none() {
            break;
        }
        cursor = next;
    }
    // a cached quote can live under the id of a parent that never arrived.
    for row in tx.list_opaque(MARKS_KIND, RecordLimits::DEFAULT).await? {
        let mut marks = read_marks(&row)?;
        let reactions = marks.reactions.remove(thread).is_some();
        if marks.remove_replies(thread).is_some() || reactions {
            put_marks(tx, row.id.as_str(), &marks, Some(&row), now).await?;
        }
    }
    Ok(changed)
}

pub(super) async fn find_message(
    tx: &mut dyn SocialTransaction,
    thread: &str,
    id: &str,
) -> Result<Option<StoredChatMessage>, PeerError> {
    Ok(find_record(tx, thread, id)
        .await?
        .map(|record| record.message)
        .filter(|message| message.content_type == CHAT_CONTENT_TYPE))
}

fn quote_key(thread: &str, reply: &str) -> String {
    format!("{thread}/{reply}")
}

pub(super) async fn remember_quote(
    tx: &mut dyn SocialTransaction,
    thread: &str,
    message: &str,
    reply: Option<&Reply>,
    at: UnixMillis,
) -> Result<(), PeerError> {
    let Some(reply) = reply else { return Ok(()) };
    if find_message(tx, thread, &reply.to).await?.is_some() {
        return Ok(());
    }
    let previous = load_marks(tx, &reply.to).await?;
    let (mut marks, row) = match previous {
        Some((marks, row)) => (marks, Some(row)),
        None => (Marks::default(), None),
    };
    let waiting = marks.references.entry(thread.to_owned()).or_default();
    if !waiting.iter().any(|id| id == message) {
        waiting.push(message.to_owned());
    }
    if let Some(quote) = &reply.quote {
        marks
            .quotes
            .insert(quote_key(thread, message), quote.clone());
    }
    put_marks(tx, &reply.to, &marks, row.as_ref(), at).await
}

pub(super) async fn resolve_replies(
    tx: &mut dyn SocialTransaction,
    thread: &str,
    parent: &str,
    at: UnixMillis,
) -> Result<Vec<String>, PeerError> {
    let Some((mut marks, row)) = load_marks(tx, parent).await? else {
        return Ok(Vec::new());
    };
    let Some(replies) = marks.remove_replies(thread) else {
        return Ok(Vec::new());
    };
    put_marks(tx, parent, &marks, Some(&row), at).await?;
    Ok(replies)
}

/// stores one message in its thread's history; false when the thread already holds its id.
pub(super) async fn put_record(
    tx: &mut dyn SocialTransaction,
    record: &ChatHistoryEntry,
) -> Result<bool, PeerError> {
    if !valid_history(record) {
        return Err(PeerError::Invalid("invalid chat message"));
    }
    let message = &record.message;
    let entry = OrderedEntry {
        id: message.id.clone(),
        at: message.sent_at,
        value: serde_json::to_value(record)?,
    };
    Ok(tx
        .put_ordered(MESSAGE_KIND, &message.thread_id, entry)
        .await?)
}

pub(super) async fn replace_message(
    tx: &mut dyn SocialTransaction,
    record: &ChatHistoryEntry,
) -> Result<bool, PeerError> {
    if !valid_history(record) {
        return Err(PeerError::Invalid("invalid chat message"));
    }
    Ok(tx
        .replace_ordered(
            MESSAGE_KIND,
            &record.message.thread_id,
            &record.message.id,
            serde_json::to_value(record)?,
        )
        .await?)
}

pub(super) async fn clear_marks(
    tx: &mut dyn SocialTransaction,
    message: &str,
    at: UnixMillis,
) -> Result<bool, PeerError> {
    let Some((_, row)) = load_marks(tx, message).await? else {
        return Ok(false);
    };
    put_marks(tx, message, &Marks::default(), Some(&row), at).await?;
    Ok(true)
}

pub(super) async fn put_thread(
    tx: &mut dyn SocialTransaction,
    thread: &ThreadRecord,
) -> Result<(), PeerError> {
    if !valid_thread(thread) {
        return Err(PeerError::Invalid("invalid chat thread"));
    }
    let at = UnixMillis::new(thread.created_at).map_err(PeerError::Invalid)?;
    groups::put_record(tx, THREAD_KIND, &thread.thread_id, thread, None, at, false).await
}

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Marks {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) status: Option<ChatMessageStatus>,
    /// the apps whose relay acked an item of this message for the recipient.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) held_by: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) recipient_read: Option<ChatCursor>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(super) reactions: BTreeMap<String, Vec<ReactionRegister>>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(super) quotes: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    references: BTreeMap<String, Vec<String>>,
}

impl Marks {
    fn remove_replies(&mut self, thread: &str) -> Option<Vec<String>> {
        let replies = self.references.remove(thread)?;
        for reply in &replies {
            self.quotes.remove(&quote_key(thread, reply));
        }
        Some(replies)
    }
}

pub(super) async fn load_marks(
    tx: &mut dyn SocialTransaction,
    message: &str,
) -> Result<Option<(Marks, OpaqueSocialRecord)>, PeerError> {
    let Ok(id) = RecordId::new(message) else {
        return Ok(None);
    };
    let Some(row) = tx
        .load_opaque(MARKS_KIND, &id, RecordLimits::DEFAULT)
        .await?
    else {
        return Ok(None);
    };
    let body = read_marks(&row)?;
    Ok(Some((body, row)))
}

fn read_marks(row: &OpaqueSocialRecord) -> Result<Marks, PeerError> {
    let id = row.id.as_str();
    if row.v != 1 || row.deleted_at.is_some() {
        return Err(corrupt(id, "unsupported or deleted chat marks record"));
    }
    Marks::deserialize(&row.value).map_err(|_| corrupt(id, "invalid chat marks record"))
}

pub(super) async fn put_marks(
    tx: &mut dyn SocialTransaction,
    message: &str,
    marks: &Marks,
    previous: Option<&OpaqueSocialRecord>,
    at: UnixMillis,
) -> Result<(), PeerError> {
    groups::put_record(tx, MARKS_KIND, message, marks, previous, at, false).await
}

pub(super) async fn put_recipient_read(
    tx: &mut dyn SocialTransaction,
    thread: &str,
    up_to: ChatCursor,
    now: UnixMillis,
) -> Result<bool, PeerError> {
    let (mut marks, row) = load_marks(tx, thread).await?.map_or_else(
        || (Marks::default(), None),
        |(marks, row)| (marks, Some(row)),
    );
    if !super::apply::advance_read(&mut marks.recipient_read, up_to) {
        return Ok(false);
    }
    put_marks(tx, thread, &marks, row.as_ref(), now).await?;
    Ok(true)
}

pub(super) async fn recipient_read(
    tx: &mut dyn SocialTransaction,
    thread: &str,
) -> Result<Option<ChatCursor>, PeerError> {
    Ok(load_marks(tx, thread)
        .await?
        .and_then(|(marks, _)| marks.recipient_read))
}

/// records how far an own message got and which apps' relays hold it; answers false when
/// nothing changed. a status never moves back from delivered or read.
pub(super) async fn put_status(
    tx: &mut dyn SocialTransaction,
    message: &str,
    status: ChatMessageStatus,
    held: &[String],
    at: UnixMillis,
) -> Result<bool, PeerError> {
    let (mut marks, previous) = match load_marks(tx, message).await? {
        Some((marks, row)) => (marks, Some(row)),
        None => (Marks::default(), None),
    };
    let mut changed = false;
    if !(marks.status == Some(status)
        || matches!(marks.status, Some(ChatMessageStatus::Read))
        || (marks.status == Some(ChatMessageStatus::Delivered)
            && status != ChatMessageStatus::Read))
    {
        marks.status = Some(status);
        changed = true;
    }
    for app in held {
        if !marks.held_by.contains(app) {
            marks.held_by.push(app.clone());
            changed = true;
        }
    }
    if !changed {
        return Ok(false);
    }
    put_marks(tx, message, &marks, previous.as_ref(), at).await?;
    Ok(true)
}

/// a sealed item waiting for its carrier: ciphertext only, never the message text.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SealedItem {
    to: PeerKey,
    device: String,
    out: u64,
    sealed: String,
}

impl TryFrom<SealedItem> for ChatCarrierEnvelope {
    type Error = PeerError;

    fn try_from(item: SealedItem) -> Result<Self, Self::Error> {
        let bytes =
            hex::decode(item.sealed).map_err(|_| PeerError::Invalid("invalid sealed chat item"))?;
        Ok(Self::new(
            item.to,
            item.device,
            item.out,
            Ciphertext::from_sealed(bytes),
        ))
    }
}

#[derive(Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub(super) enum OutBody {
    Plain {
        conversation: String,
        content: ChatContent,
    },
    Sealed {
        items: Vec<SealedItem>,
        text: bool,
    },
}

impl OutBody {
    pub(super) fn sealed(items: &[ChatCarrierEnvelope], text: bool) -> Self {
        Self::Sealed {
            items: items
                .iter()
                .map(|item| SealedItem {
                    to: item.to.clone(),
                    device: item.device.clone(),
                    out: item.out,
                    sealed: hex::encode(item.sealed.as_bytes()),
                })
                .collect(),
            text,
        }
    }

    pub(super) fn is_text(&self) -> bool {
        match self {
            Self::Plain { content, .. } => {
                matches!(content.kind, super::content::Kind::Text { .. })
            }
            Self::Sealed { text, .. } => *text,
        }
    }
}

/// a tombstone means the carrier finished before the generic outbox recorded acceptance.
pub(super) async fn load_out(
    tx: &mut dyn SocialTransaction,
    message: &str,
) -> Result<Option<(OpaqueSocialRecord, Option<OutBody>)>, PeerError> {
    let id = RecordId::new(message).map_err(PeerError::Invalid)?;
    let Some(row) = tx.load_opaque(OUT_KIND, &id, OUT_LIMITS).await? else {
        return Ok(None);
    };
    if row.v != 1 {
        return Err(corrupt(message, "unsupported chat outbox record version"));
    }
    let body = if row.deleted_at.is_some() {
        None
    } else {
        Some(
            serde_json::from_value(row.value.clone())
                .map_err(|_| corrupt(message, "invalid chat outbox record"))?,
        )
    };
    Ok(Some((row, body)))
}

pub(super) async fn put_out(
    tx: &mut dyn SocialTransaction,
    message: &str,
    body: Option<&OutBody>,
    previous: Option<&OpaqueSocialRecord>,
    at: UnixMillis,
) -> Result<OpaqueSocialRecord, PeerError> {
    let id = RecordId::new(message).map_err(PeerError::Invalid)?;
    let row = OpaqueSocialRecord::new(
        OUT_KIND.to_owned(),
        id.clone(),
        previous.map_or(0, |row| row.revision + 1),
        at.get(),
        body.is_none().then_some(at.get()),
        1,
        serde_json::to_value(body)?,
    )
    .map_err(PeerError::Invalid)?;
    tx.compare_exchange_opaque(
        OUT_KIND,
        &id,
        previous.map(|row| row.revision),
        row.clone(),
        OUT_LIMITS,
    )
    .await?;
    Ok(row)
}

/// a thread and its messages, written as local history; used to seed a demo world and scenarios.
#[cfg_attr(not(any(test, feature = "world")), allow(dead_code))]
pub(crate) async fn write_chat_history(
    store: &dyn SocialStore,
    thread: &ThreadRecord,
    messages: &[StoredChatMessage],
) -> Result<(), PeerError> {
    if !valid_thread(thread) || !messages.iter().all(valid_message) {
        return Err(PeerError::Invalid("invalid chat history"));
    }
    let mut tx = store.begin().await?;
    let result = async {
        if load_thread(tx.as_mut(), &thread.thread_id).await?.is_none() {
            let at = UnixMillis::new(thread.created_at).map_err(PeerError::Invalid)?;
            let id = &thread.thread_id;
            groups::put_record(tx.as_mut(), THREAD_KIND, id, thread, None, at, false).await?;
        }
        for message in messages {
            let record = ChatHistoryEntry {
                message: message.clone(),
                nonce: message.id.clone(),
                edit: None,
            };
            let entry = OrderedEntry {
                id: message.id.clone(),
                at: message.sent_at,
                value: serde_json::to_value(record)?,
            };
            tx.put_ordered(MESSAGE_KIND, &thread.thread_id, entry)
                .await?;
        }
        Ok::<_, PeerError>(())
    }
    .await;
    match result {
        Ok(()) => Ok(tx.commit().await?),
        Err(error) => {
            tx.rollback().await;
            Err(error)
        }
    }
}
