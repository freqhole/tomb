//! sealed send and receive. `send` writes the message and its outbox item in one transaction; the
//! `chat-message` outbox kind seals the content once, keeps the ciphertext items (never the text)
//! until the carrier took each one, and records how far the message got. `receive` opens an item
//! through the seal and stores a chat message from a friend once.

use std::{collections::VecDeque, sync::Arc};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::{
    identity::PeerKey,
    social::{SocialLimitName, UnixMillis},
};

use super::{
    friend_check,
    records::{
        find_message, list_threads, load_sealed, load_thread, put_message, put_sealed, put_status,
        put_thread, ThreadRecord,
    },
    CarrierReceipt, ChatCarrierEnvelope, ChatError, ChatErrorCode, ChatEvent, ChatMessageStatus,
    Ciphertext, CiphertextCarrier, PeerChatOptions, StoredChatMessage, CHAT_CONTENT_TYPE,
};
use crate::peer::core::{
    devices::sync::write_chat_read,
    notifications::{entry, person},
    outbox::{OutboxDelivery, OutboxDraft, OutboxHandler, OutboxItem},
    Context, PeerError,
};
use crate::sync::merge::SyncRecord;

pub(crate) const CHAT_OUTBOX: &str = "chat-message";
/// how far past the receiver's clock a `sentAt` may be before the receive time replaces it.
pub const CHAT_CLOCK_SKEW_MS: i64 = 120_000;

/// what travels inside the seal, under the content type `haruspex:chat`.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChatContent {
    v: u8,
    thread_id: String,
    message_id: String,
    sent_at: i64,
    text: String,
}

/// the outbox item's `payloadRef` is `{sentAt}/{thread}`: enough to find the message again.
pub(super) fn outbox_ref(item: &OutboxItem) -> Option<(i64, &str)> {
    let (at, thread) = item.payload_ref.split_once('/')?;
    Some((at.parse().ok()?, thread))
}

fn pair(thread: &ThreadRecord, me: &PeerKey, friend: &PeerKey) -> bool {
    thread.members.len() == 2 && thread.members.contains(me) && thread.members.contains(friend)
}

/// runs `work` in one transaction, committed when it succeeds.
macro_rules! in_tx {
    ($ctx:expr, |$tx:ident| $work:expr) => {{
        let mut guard = $ctx.options.store.begin().await.map_err(PeerError::from)?;
        let result = {
            let $tx = guard.as_mut();
            async { $work }.await
        };
        match result {
            Ok(value) => {
                guard.commit().await.map_err(PeerError::from)?;
                Ok(value)
            }
            Err(error) => {
                guard.rollback().await;
                Err(error)
            }
        }
    }};
}

/// the oldest thread with just this friend, or a new one.
pub(super) async fn thread_with(ctx: &Context, friend: &PeerKey) -> Result<String, ChatError> {
    let me = ctx.key().clone();
    let now = ctx.options.clock.now();
    let found: Result<String, ChatError> = in_tx!(ctx, |tx| {
        let threads = list_threads(tx).await?;
        if let Some(thread) = threads
            .iter()
            .filter(|thread| pair(thread, &me, friend))
            .min_by(|a, b| (a.created_at, &a.thread_id).cmp(&(b.created_at, &b.thread_id)))
        {
            return Ok(thread.thread_id.clone());
        }
        ctx.check_limit(SocialLimitName::ChatThreads, threads.len())
            .map_err(ChatError::limited)?;
        let thread = ThreadRecord {
            thread_id: ctx.options.ids.next("chat-thread"),
            members: vec![me.clone(), friend.clone()],
            created_at: now.get(),
        };
        put_thread(tx, &thread).await?;
        Ok(thread.thread_id)
    });
    let thread = found?;
    ctx.changed();
    Ok(thread)
}

pub(super) async fn send(
    ctx: &Arc<Context>,
    thread: &str,
    text: &str,
) -> Result<String, ChatError> {
    let me = ctx.key().clone();
    let record = {
        let mut tx = ctx.options.store.begin().await.map_err(PeerError::from)?;
        let record = load_thread(tx.as_mut(), thread).await;
        tx.rollback().await;
        record?.ok_or_else(ChatError::not_found)?
    };
    let others: Vec<_> = record.members.iter().filter(|key| **key != me).collect();
    // assumption (CHAT): a thread of more than two needs group sealing (CHAT-2); one model, one
    // audience per thread until then.
    let [friend] = others.as_slice() else {
        return Err(ChatError::new(
            ChatErrorCode::Unavailable,
            "sealing for a thread of more than two is not here yet",
        ));
    };
    let friend = (*friend).clone();
    friend_check(ctx, &friend).await?;
    let pending = ctx
        .outbox_active(CHAT_OUTBOX)
        .await?
        .iter()
        .filter(|item| outbox_ref(item).is_some_and(|(_, held)| held == thread))
        .count();
    ctx.check_limit(SocialLimitName::ChatPending, pending)
        .map_err(ChatError::limited)?;
    let now = ctx.options.clock.now();
    let id = ctx.options.ids.next("chat-message");
    let mut message = StoredChatMessage::new(&id, thread, me, now.get(), text);
    message.status = Some(ChatMessageStatus::Pending);
    ctx.outbox_start().await?;
    let inserted: Result<OutboxItem, PeerError> = in_tx!(ctx, |tx| {
        put_message(tx, &message).await?;
        let draft = OutboxDraft {
            id: id.clone(),
            kind: CHAT_OUTBOX.to_owned(),
            target: friend.clone(),
            payload_ref: format!("{}/{thread}", now.get()),
            expires_at: None,
        };
        ctx.outbox_insert(tx, draft).await
    });
    let item = inserted.map_err(|error| match error {
        PeerError::LimitReached(limited) => ChatError::limited(limited),
        error => error.into(),
    })?;
    ctx.chat_emit(ChatEvent::Message {
        thread: thread.to_owned(),
        message: id.clone(),
    });
    ctx.changed();
    let task = Arc::clone(ctx);
    ctx.tasks.lock().unwrap().spawn_on(
        async move {
            if let Err(error) = task.outbox_committed(item).await {
                task.finding("chat_send_attempt_failed", error);
            }
        },
        &ctx.runtime,
    );
    Ok(id)
}

/// records an own message's status and emits `chat.status` when it changed.
pub(super) async fn set_status(
    ctx: &Context,
    thread: &str,
    message: &str,
    status: ChatMessageStatus,
) -> Result<(), PeerError> {
    let now = ctx.options.clock.now();
    let changed = in_tx!(ctx, |tx| put_status(tx, message, status, now).await)?;
    if changed {
        ctx.chat_emit(ChatEvent::Status {
            thread: thread.to_owned(),
            message: message.to_owned(),
            status,
        });
        ctx.changed();
    }
    Ok(())
}

pub(crate) struct ChatOutbox;

#[async_trait]
impl OutboxHandler for ChatOutbox {
    async fn send(&self, ctx: &Context, item: &OutboxItem) -> OutboxDelivery {
        let Some(chat) = ctx.options.chat.as_ref() else {
            return OutboxDelivery::Retry("chat has no seal".into());
        };
        let Some((sent_at, thread)) = outbox_ref(item) else {
            return OutboxDelivery::Fail("invalid chat outbox item".into());
        };
        #[cfg(feature = "seal")]
        crate::peer::core::sealed::sync(ctx, &item.target).await;
        match carry(ctx, chat, item, sent_at, thread).await {
            Ok(delivery) => delivery,
            Err(error) => OutboxDelivery::Retry(error.to_string()),
        }
    }
}

/// seals the message once (the ciphertext items are kept before any leaves), then hands each
/// item still waiting to the carrier, in order, until one is refused.
async fn carry(
    ctx: &Context,
    chat: &PeerChatOptions,
    item: &OutboxItem,
    sent_at: i64,
    thread: &str,
) -> Result<OutboxDelivery, PeerError> {
    let now = ctx.options.clock.now();
    let id = item.id.as_str();
    let sealed = in_tx!(ctx, |tx| load_sealed(tx, id).await)?;
    let waiting = match sealed {
        Some((items, _)) => items,
        None => {
            let message = in_tx!(ctx, |tx| find_message(tx, thread, id, sent_at).await)?;
            let Some(message) = message else {
                return Ok(OutboxDelivery::Fail("the chat message is gone".into()));
            };
            let content = serde_json::to_vec(&ChatContent {
                v: 1,
                thread_id: message.thread_id,
                message_id: message.id,
                sent_at: message.sent_at,
                text: message.text,
            })?;
            let items = match chat
                .seal
                .seal(&item.target, CHAT_CONTENT_TYPE, &content, now)
                .await
            {
                Ok(items) => items,
                Err(reason) => return Ok(OutboxDelivery::Retry(reason)),
            };
            in_tx!(ctx, |tx| put_sealed(tx, id, &items, None, now).await)?;
            items
        }
    };
    let Some(carrier) = carrier(ctx, chat) else {
        return Ok(OutboxDelivery::Retry("chat has no carrier".into()));
    };
    let mut queue = VecDeque::from(waiting);
    let mut held = false;
    let mut refused = None;
    while let Some(envelope) = queue.pop_front() {
        let receipt = carrier.deliver(&envelope).await;
        let released = chat.seal.acked(envelope.out, receipt.clone(), now).await;
        match receipt {
            Ok(receipt) => held |= receipt == CarrierReceipt::Held,
            Err(reason) => {
                queue.push_front(envelope);
                refused = Some(reason);
            }
        }
        queue.extend(released);
        if refused.is_some() {
            break;
        }
    }
    let left: Vec<_> = queue.into();
    in_tx!(ctx, |tx| {
        let previous = load_sealed(tx, id).await?.map(|(_, row)| row);
        put_sealed(tx, id, &left, previous.as_ref(), now).await
    })?;
    if let Some(reason) = refused {
        return Ok(OutboxDelivery::Retry(reason));
    }
    let status = if held {
        ChatMessageStatus::Sent
    } else {
        ChatMessageStatus::Delivered
    };
    set_status(ctx, thread, id, status).await?;
    Ok(OutboxDelivery::Accepted)
}

/// the carrier a peer's chat items leave by: the one configured, else the peer's own wire.
pub(in crate::peer::core) fn carrier(
    ctx: &Context,
    chat: &PeerChatOptions,
) -> Option<Arc<dyn CiphertextCarrier>> {
    #[cfg(feature = "seal")]
    let wire = Some(crate::peer::core::sealed::carrier(ctx));
    #[cfg(not(feature = "seal"))]
    let wire = {
        let _ = ctx;
        None
    };
    chat.carrier.clone().or(wire)
}

/// hands items the seal answered with to the carrier, each outcome back to the seal, until none
/// are left; one that cannot leave now is acked failed and left to the seal's retries.
pub(in crate::peer::core) async fn carry_all(
    ctx: &Context,
    chat: &PeerChatOptions,
    items: Vec<ChatCarrierEnvelope>,
) {
    let Some(carrier) = carrier(ctx, chat) else {
        return;
    };
    let now = ctx.options.clock.now();
    let mut queue = VecDeque::from(items);
    while let Some(envelope) = queue.pop_front() {
        let receipt = carrier.deliver(&envelope).await;
        let left = receipt.is_ok();
        let released = chat.seal.acked(envelope.out, receipt, now).await;
        if left {
            queue.extend(released);
        }
    }
}

/// opens an item and stores what it carries; answers whether the item is done with.
pub(in crate::peer::core) async fn receive(
    ctx: &Context,
    sealed: &Ciphertext,
) -> Result<bool, ChatError> {
    let Some(chat) = ctx.options.chat.as_ref() else {
        return Err(ChatError::unavailable());
    };
    let now = ctx.options.clock.now();
    let opened = chat.seal.open(sealed, now).await;
    for item in opened.chats {
        // assumption (CHAT): other content types wait for the app registry (SEAL-ONE).
        if item.content_type != CHAT_CONTENT_TYPE {
            continue;
        }
        let Ok(content) = serde_json::from_slice::<ChatContent>(&item.body) else {
            continue;
        };
        if content.v == 1 {
            store_received(ctx, item.sender, content, now).await?;
        }
    }
    carry_all(ctx, chat, opened.carry).await;
    Ok(opened.taken)
}

async fn store_received(
    ctx: &Context,
    sender: PeerKey,
    content: ChatContent,
    now: UnixMillis,
) -> Result<(), ChatError> {
    let me = ctx.key().clone();
    // a sibling's own message is history sync, not chat (carried); a stranger or a blocked
    // peer is dropped without a trace.
    if sender == me || friend_check(ctx, &sender).await.is_err() {
        return Ok(());
    }
    let max = ctx.options.limits.get(SocialLimitName::ChatText);
    if content.text.trim().is_empty() || content.text.chars().count() > max {
        return Ok(());
    }
    // the sender's clock orders the thread, but never from the future.
    let sent_at = if content.sent_at < 0 || content.sent_at > now.get() + CHAT_CLOCK_SKEW_MS {
        now.get()
    } else {
        content.sent_at
    };
    let guard = ctx.notification_guard().await;
    let viewing = ctx.notification_context();
    let muted = ctx.chat_mutes().await?;
    let stored: Result<Option<(String, Option<SyncRecord>)>, ChatError> = in_tx!(ctx, |tx| {
        let thread = match load_thread(tx, &content.thread_id).await {
            Ok(Some(thread)) if thread.members.contains(&sender) => thread.thread_id,
            Ok(Some(_)) => return Ok(None),
            // an id that is not a valid thread id is not a thread.
            Err(_) => return Ok(None),
            Ok(None) => {
                let threads = list_threads(tx).await?;
                // assumption (CHAT): both sides opened at once; the first thread with this
                // friend keeps the history (re-addressing by the smaller id is CHAT-1 work).
                match threads.iter().find(|thread| pair(thread, &me, &sender)) {
                    Some(thread) => thread.thread_id.clone(),
                    None => {
                        ctx.check_limit(SocialLimitName::ChatThreads, threads.len())
                            .map_err(ChatError::limited)?;
                        let thread = ThreadRecord {
                            thread_id: content.thread_id.clone(),
                            members: vec![me.clone(), sender.clone()],
                            created_at: sent_at,
                        };
                        if put_thread(tx, &thread).await.is_err() {
                            return Ok(None);
                        }
                        thread.thread_id
                    }
                }
            }
        };
        let message = StoredChatMessage::new(
            &content.message_id,
            &thread,
            sender.clone(),
            sent_at,
            &content.text,
        );
        match put_message(tx, &message).await {
            Ok(true) => {
                let read = if viewing.focused && viewing.thread.as_deref() == Some(&thread) {
                    write_chat_read(
                        tx,
                        ctx.options.signer.key(),
                        &thread,
                        &message.cursor(),
                        now,
                    )
                    .await?
                } else {
                    None
                };
                Ok(Some((thread, read)))
            }
            Ok(false) | Err(PeerError::Invalid(_)) => Ok(None),
            Err(error) => Err(error.into()),
        }
    });
    drop(guard);
    if let Some((thread, read)) = stored? {
        if let Some(read) = read {
            ctx.queue_sync(vec![read]);
        }
        if !(viewing.focused && viewing.thread.as_deref() == Some(&thread))
            && !muted.get(&thread).copied().unwrap_or(false)
        {
            let mut row = entry(
                "chat-message",
                &content.message_id,
                now.get(),
                Some(person(&sender, None)),
                "inbox-notification-chat-preview",
            );
            row.target.id.clone_from(&thread);
            row.summary
                .values
                .insert("text".to_owned(), serde_json::json!(content.text));
            if viewing.focused {
                ctx.chat_sound(&row).await?;
            } else {
                ctx.add_inbox_entry(row);
            }
        }
        ctx.chat_emit(ChatEvent::Message {
            thread,
            message: content.message_id,
        });
        ctx.changed();
    }
    Ok(())
}
