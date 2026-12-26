//! chat history at rest: a thread is an owner-bound opaque social record, its messages are one
//! ordered stream (kind `chat_message`, stream = thread id), and the read marker is the synced
//! `chat_read` record. an own message's delivery status (`chat_status`) and its sealed items
//! waiting for a carrier (`chat_sealed`, ciphertext only) are opaque records keyed by message id.
//! none of these leave the device except the read marker, to siblings.

use serde::{Deserialize, Serialize};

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
    ChatCarrierEnvelope, ChatMessageStatus, Ciphertext, StoredChatMessage, CHAT_CONTENT_TYPE,
};
use crate::peer::core::{groups, PeerError};

const THREAD_KIND: &str = "chat_thread";
const MESSAGE_KIND: &str = "chat_message";
const STATUS_KIND: &str = "chat_status";
const SEALED_KIND: &str = "chat_sealed";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ThreadRecord {
    pub(crate) thread_id: String,
    /// everyone in the thread, this identity included.
    pub(crate) members: Vec<PeerKey>,
    pub(crate) created_at: i64,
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
    chat_id(&message.id)
        && chat_id(&message.thread_id)
        && UnixMillis::new(message.sent_at).is_ok()
        && message.text.chars().count() <= SocialLimitName::ChatText.bounds().1
        && message.content_type == CHAT_CONTENT_TYPE
}

fn corrupt(id: &str, reason: &str) -> PeerError {
    SocialStoreError::CorruptRecord {
        record_id: id.to_owned(),
        reason: reason.to_owned(),
    }
    .into()
}

pub(super) async fn list_threads(
    tx: &mut dyn SocialTransaction,
) -> Result<Vec<ThreadRecord>, PeerError> {
    let mut threads = Vec::new();
    for row in tx.list_opaque(THREAD_KIND, RecordLimits::DEFAULT).await? {
        let body: ThreadRecord = serde_json::from_value(row.value)
            .ok()
            .filter(|body| valid_thread(body) && body.thread_id == row.id.as_str())
            .ok_or_else(|| corrupt(row.id.as_str(), "invalid chat thread record"))?;
        if row.deleted_at.is_none() {
            threads.push(body);
        }
    }
    Ok(threads)
}

pub(super) async fn load_thread(
    tx: &mut dyn SocialTransaction,
    thread: &str,
) -> Result<Option<ThreadRecord>, PeerError> {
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
    serde_json::from_value(row.value)
        .ok()
        .filter(valid_thread)
        .map(Some)
        .ok_or_else(|| corrupt(thread, "invalid chat thread record"))
}

pub(super) async fn page_messages(
    tx: &mut dyn SocialTransaction,
    thread: &str,
    page: &OrderedPage,
) -> Result<Vec<StoredChatMessage>, PeerError> {
    let mut messages = Vec::new();
    for entry in tx.page_ordered(MESSAGE_KIND, thread, page).await? {
        let mut message = serde_json::from_value::<StoredChatMessage>(entry.value)
            .ok()
            .filter(|body| {
                valid_message(body)
                    && body.id == entry.id
                    && body.sent_at == entry.at
                    && body.thread_id == thread
            })
            .ok_or_else(|| corrupt(&entry.id, "invalid chat message record"))?;
        // a message is written once; how far an own one got lives beside it.
        if message.status.is_some() {
            if let Some((status, _)) = load_status(tx, &message.id).await? {
                message.status = Some(status);
            }
        }
        messages.push(message);
    }
    Ok(messages)
}

/// stores one message in its thread's history; false when the thread already holds its id.
pub(super) async fn put_message(
    tx: &mut dyn SocialTransaction,
    message: &StoredChatMessage,
) -> Result<bool, PeerError> {
    if !valid_message(message) {
        return Err(PeerError::Invalid("invalid chat message"));
    }
    let entry = OrderedEntry {
        id: message.id.clone(),
        at: message.sent_at,
        value: serde_json::to_value(message)?,
    };
    Ok(tx
        .put_ordered(MESSAGE_KIND, &message.thread_id, entry)
        .await?)
}

/// the message `id` sent at `sent_at` in `thread`.
pub(super) async fn find_message(
    tx: &mut dyn SocialTransaction,
    thread: &str,
    id: &str,
    sent_at: i64,
) -> Result<Option<StoredChatMessage>, PeerError> {
    let page = OrderedPage::Before {
        cursor: Some(OrderedCursor {
            at: sent_at.saturating_add(1),
            id: "0".to_owned(),
        }),
        limit: ORDERED_PAGE_MAX,
    };
    Ok(page_messages(tx, thread, &page)
        .await?
        .into_iter()
        .take_while(|message| message.sent_at == sent_at)
        .find(|message| message.id == id))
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

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StatusBody {
    status: ChatMessageStatus,
}

async fn load_status(
    tx: &mut dyn SocialTransaction,
    message: &str,
) -> Result<Option<(ChatMessageStatus, OpaqueSocialRecord)>, PeerError> {
    let Ok(id) = RecordId::new(message) else {
        return Ok(None);
    };
    let Some(row) = tx
        .load_opaque(STATUS_KIND, &id, RecordLimits::DEFAULT)
        .await?
    else {
        return Ok(None);
    };
    let body: StatusBody = serde_json::from_value(row.value.clone())
        .map_err(|_| corrupt(message, "invalid chat status record"))?;
    Ok(Some((body.status, row)))
}

/// records how far an own message got; answers false when it already was there.
pub(super) async fn put_status(
    tx: &mut dyn SocialTransaction,
    message: &str,
    status: ChatMessageStatus,
    at: UnixMillis,
) -> Result<bool, PeerError> {
    let previous = load_status(tx, message).await?;
    if previous
        .as_ref()
        .is_some_and(|(current, _)| *current == status)
    {
        return Ok(false);
    }
    let previous = previous.map(|(_, row)| row);
    let body = StatusBody { status };
    groups::put_record(
        tx,
        STATUS_KIND,
        message,
        &body,
        previous.as_ref(),
        at,
        false,
    )
    .await?;
    Ok(true)
}

/// a sealed item waiting for its carrier: ciphertext only, never the message text.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SealedItem {
    to: PeerKey,
    device: String,
    out: u64,
    sealed: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct SealedBody {
    items: Vec<SealedItem>,
}

/// the sealed items of `message` not yet carried; `None` when it was never sealed.
pub(super) async fn load_sealed(
    tx: &mut dyn SocialTransaction,
    message: &str,
) -> Result<Option<(Vec<ChatCarrierEnvelope>, OpaqueSocialRecord)>, PeerError> {
    let Ok(id) = RecordId::new(message) else {
        return Ok(None);
    };
    let Some(row) = tx
        .load_opaque(SEALED_KIND, &id, RecordLimits::DEFAULT)
        .await?
    else {
        return Ok(None);
    };
    let body: SealedBody = serde_json::from_value(row.value.clone())
        .map_err(|_| corrupt(message, "invalid sealed chat record"))?;
    let items = body
        .items
        .into_iter()
        .map(|item| {
            let bytes =
                hex::decode(&item.sealed).map_err(|_| corrupt(message, "invalid sealed item"))?;
            Ok(ChatCarrierEnvelope::new(
                item.to,
                item.device,
                item.out,
                Ciphertext::from_sealed(bytes),
            ))
        })
        .collect::<Result<_, PeerError>>()?;
    Ok(Some((items, row)))
}

pub(super) async fn put_sealed(
    tx: &mut dyn SocialTransaction,
    message: &str,
    items: &[ChatCarrierEnvelope],
    previous: Option<&OpaqueSocialRecord>,
    at: UnixMillis,
) -> Result<(), PeerError> {
    let body = SealedBody {
        items: items
            .iter()
            .map(|item| SealedItem {
                to: item.to.clone(),
                device: item.device.clone(),
                out: item.out,
                sealed: hex::encode(item.sealed.as_bytes()),
            })
            .collect(),
    };
    // the record stays, deleted, once every item was carried: a replayed attempt seals nothing.
    let done = items.is_empty();
    groups::put_record(tx, SEALED_KIND, message, &body, previous, at, done).await
}

/// a thread and its messages, written as local history; used to seed a demo world and scenarios.
#[cfg_attr(
    not(any(test, feature = "test-utils", feature = "iroh")),
    allow(dead_code)
)]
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
            let entry = OrderedEntry {
                id: message.id.clone(),
                at: message.sent_at,
                value: serde_json::to_value(message)?,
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
