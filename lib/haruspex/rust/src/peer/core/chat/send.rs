//! the transactional chat outbox and its ciphertext-only carrier.

use std::{collections::VecDeque, sync::Arc};

use async_trait::async_trait;

use crate::peer::core::{
    outbox::{OutboxDelivery, OutboxDraft, OutboxHandler, OutboxItem, OutboxStatus},
    Context, PeerCore, PeerError,
};
use crate::{
    identity::PeerKey,
    social::{LimitReached, OpaqueSocialRecord, SocialLimitName, SocialTransaction, UnixMillis},
};

use super::{
    apply,
    content::{hex_id, id, pair_thread, ChatContent, Kind, Reply, CHAT_QUOTE_MAX},
    friend_check, friend_or_waiting,
    history::known_thread,
    records::{
        find_message, find_record, list_threads, load_out, load_thread, load_thread_row, put_out,
        put_record, put_status, put_thread, recipient_read, resolve_replies, ChatHistoryEntry,
        OutBody, ThreadRecord,
    },
    CarrierReceipt, ChatCarrierEnvelope, ChatCursor, ChatError, ChatErrorCode, ChatEvent,
    ChatMessageStatus, ChatSendInput, CiphertextCarrier, PeerChat, PeerChatOptions,
    CHAT_CONTENT_TYPE,
};

pub(crate) const CHAT_OUTBOX: &str = "chat-message";

pub(super) async fn queue_event(
    ctx: &Context,
    tx: &mut dyn SocialTransaction,
    thread: &str,
    friend: &PeerKey,
    content: ChatContent,
    active: &[OutboxItem],
    replace: Option<(OutboxItem, OpaqueSocialRecord)>,
) -> Result<OutboxItem, ChatError> {
    content.encode()?;
    let now = ctx.options.clock.now();
    let id = id(ctx.key(), &content.nonce)?;
    let body = OutBody::Plain {
        conversation: thread.to_owned(),
        content,
    };
    if let Some((item, row)) = replace {
        put_out(tx, &item.id, Some(&body), Some(&row), now).await?;
        return Ok(item);
    }
    ctx.check_limit(
        SocialLimitName::ChatPending,
        active.iter().filter(|item| &item.target == friend).count(),
    )
    .map_err(ChatError::limited)?;
    put_out(tx, &id, Some(&body), None, now).await?;
    Ok(ctx
        .outbox_insert(
            tx,
            OutboxDraft {
                id: id.clone(),
                kind: CHAT_OUTBOX.to_owned(),
                target: friend.clone(),
                payload_ref: id,
                expires_at: None,
            },
        )
        .await?)
}

pub(super) async fn queue_read(
    ctx: &Context,
    tx: &mut dyn SocialTransaction,
    thread: &str,
    up_to: &ChatCursor,
    active: &[OutboxItem],
    now: UnixMillis,
) -> Result<Option<OutboxItem>, ChatError> {
    let Some(record) = load_thread(tx, thread).await? else {
        return Ok(None);
    };
    let Some(friend) = record.pair_peer(ctx.key()) else {
        return Ok(None);
    };
    if pair_thread(ctx.key(), friend)? != thread {
        return Ok(None);
    }
    let Some(target) = super::records::latest_record(tx, thread, |record| {
        let message = &record.message;
        &message.author == friend
            && message.deleted.is_none()
            && super::apply::cursor_key(message.sent_at, &message.id)
                <= super::apply::cursor_key(up_to.at, &up_to.id)
            && hex_id(&message.id)
    })
    .await?
    else {
        return Ok(None);
    };
    let mut replace = None;
    for item in active.iter().filter(|item| &item.target == friend) {
        if let Some((
            row,
            Some(OutBody::Plain {
                conversation,
                content:
                    ChatContent {
                        kind: Kind::Read { to },
                        ..
                    },
            }),
        )) = load_out(tx, &item.id).await?
        {
            if conversation == thread {
                if find_record(tx, thread, &to).await?.is_some_and(|row| {
                    super::apply::cursor_key(row.message.sent_at, &row.message.id)
                        >= super::apply::cursor_key(target.message.sent_at, &target.message.id)
                }) {
                    return Ok(None);
                }
                replace = Some((item.clone(), row));
                break;
            }
        }
    }
    let nonce = id(
        ctx.options.signer.key(),
        &ctx.options.ids.next("chat-message"),
    )?;
    let content = ChatContent::read(nonce, now.get(), &target.message.id);
    queue_event(ctx, tx, thread, friend, content, active, replace)
        .await
        .map(Some)
}

pub(super) async fn queue_local_read(ctx: &Context, thread: &str) {
    if ctx.options.chat.is_none() {
        return;
    }
    let Some(ctx) = ctx.weak.upgrade() else {
        return;
    };
    let queued: Result<_, ChatError> = async {
        let _guard = ctx.chat.mutation.lock().await;
        let Some(up_to) = ctx.chat_reads().await?.remove(thread) else {
            return Ok(None);
        };
        let Some(pair) = in_tx!(ctx, |tx| load_thread(tx, thread).await)? else {
            return Ok(None);
        };
        let Some(friend) = pair.pair_peer(ctx.key()) else {
            return Ok(None);
        };
        match friend_check(&ctx, friend).await {
            Ok(()) => {}
            Err(error)
                if matches!(
                    error.code,
                    ChatErrorCode::NotAFriend | ChatErrorCode::Blocked
                ) =>
            {
                return Ok(None);
            }
            Err(error) => return Err(error),
        }
        ctx.outbox_start().await?;
        let active = ctx.outbox_active(CHAT_OUTBOX).await?;
        let now = ctx.options.clock.now();
        in_tx!(ctx, |tx| queue_read(&ctx, tx, thread, &up_to, &active, now)
            .await)
    }
    .await;
    match queued {
        Ok(Some(item)) => schedule_event(&ctx, item),
        Ok(None) => {}
        Err(error) => ctx.finding("chat_read_queue_failed", error),
    }
}

pub(super) fn schedule_event(ctx: &Arc<Context>, item: OutboxItem) {
    let task = Arc::clone(ctx);
    ctx.tasks.lock().unwrap().spawn_on(
        async move {
            if let Err(error) = task.outbox_committed(item).await {
                task.finding("chat_send_attempt_failed", error);
            }
        },
        &ctx.runtime,
    );
}

fn short_thread(thread: &str) -> &str {
    let id = thread.strip_prefix("chat-thread:").unwrap_or(thread);
    id.get(..8)
        .filter(|id| id.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .unwrap_or("unknown")
}

impl PeerChat<'_> {
    /// stores a message and queues it for sealed delivery.
    pub async fn send<'a>(
        &self,
        thread: &str,
        input: impl Into<ChatSendInput<'a>>,
    ) -> Result<String, ChatError> {
        let result = async {
            let input = input.into();
            known_thread(self.0, thread).await?;
            if input.text.trim().is_empty() {
                return Err(ChatError::new(
                    ChatErrorCode::InvalidText,
                    "a chat message needs text",
                ));
            }
            let length = input.text.chars().count();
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
            send(self.0, thread, input).await
        }
        .await;
        if let Some(error) = result
            .as_ref()
            .err()
            .filter(|error| error.code != ChatErrorCode::StaleThread)
        {
            tracing::warn!(
                code = "chat.send_refused",
                reason = error.code.as_str(),
                stored = short_thread(thread),
                limit = error
                    .limit
                    .as_ref()
                    .map(|limit| limit.limit.as_str())
                    .unwrap_or("none"),
                "chat send refused"
            );
        }
        result
    }
}

macro_rules! retry_write {
    ($ctx:expr, |$tx:ident| $work:expr) => {{
        let mut attempts = 0;
        loop {
            let result: Result<_, PeerError> = async {
                let mut guard = $ctx.options.store.begin().await?;
                let result = {
                    let $tx = guard.as_mut();
                    async { $work }.await
                };
                match result {
                    Ok(value) => guard
                        .commit()
                        .await
                        .map(|()| value)
                        .map_err(PeerError::from),
                    Err(error) => {
                        guard.rollback_checked().await?;
                        Err(error)
                    }
                }
            }
            .await;
            match result {
                Err(PeerError::Social(crate::social::SocialError::Store(
                    crate::social::SocialStoreError::Conflict { .. },
                ))) if attempts < 15 => {
                    attempts += 1;
                    tokio::task::yield_now().await;
                }
                result => break result,
            }
        }
    }};
}

pub(super) async fn ensure_pair(
    ctx: &Context,
    tx: &mut dyn SocialTransaction,
    thread: &str,
    peer: &PeerKey,
    at: i64,
) -> Result<(), ChatError> {
    if let Some(record) = load_thread(tx, thread).await? {
        if record.pair_peer(ctx.key()) != Some(peer) {
            return Err(
                PeerError::Invalid("stored chat members do not match their conversation").into(),
            );
        }
    } else {
        ctx.check_limit(
            SocialLimitName::ChatThreads,
            list_threads(tx, ctx.key()).await?.len(),
        )
        .map_err(ChatError::limited)?;
        put_thread(
            tx,
            &ThreadRecord {
                thread_id: thread.to_owned(),
                members: vec![ctx.key().clone(), peer.clone()],
                created_at: at,
            },
        )
        .await?;
    }
    Ok(())
}

pub(super) async fn thread_with(ctx: &Context, friend: &PeerKey) -> Result<String, ChatError> {
    let thread = pair_thread(ctx.key(), friend)?;
    in_tx!(ctx, |tx| ensure_pair(
        ctx,
        tx,
        &thread,
        friend,
        ctx.options.clock.now().get()
    )
    .await)?;
    ctx.changed();
    Ok(thread)
}

pub(super) async fn send(
    ctx: &Arc<Context>,
    thread: &str,
    input: ChatSendInput<'_>,
) -> Result<String, ChatError> {
    let me = ctx.key();
    let (record, raw) =
        in_tx!(ctx, |tx| load_thread_row(tx, thread).await)?.ok_or_else(ChatError::not_found)?;
    let Some(friend) = record.pair_peer(me) else {
        return Err(ChatError::new(
            ChatErrorCode::Unavailable,
            "sealing needs a derived pair thread",
        ));
    };
    let derived = pair_thread(me, friend)?;
    if derived != thread {
        let canonical = record.members.iter().enumerate().all(|(index, key)| {
            key.canonical_text().ok().as_deref() == raw["members"][index].as_str()
        });
        let short_peer =
            |key: &PeerKey| hex::encode(&key.public_key[..key.public_key.len().min(4)]);
        tracing::warn!(
            code = "chat.thread_mismatch",
            reason = "stale_thread",
            stored = short_thread(thread),
            derived = short_thread(&derived),
            members = ?[short_peer(me), short_peer(friend)],
            canonical,
            "chat send refused"
        );
        return Err(ChatError::new(
            ChatErrorCode::StaleThread,
            "this conversation is stale",
        ));
    }
    friend_or_waiting(ctx, friend).await?;
    let pending = ctx
        .outbox_active(CHAT_OUTBOX)
        .await?
        .iter()
        .filter(|item| &item.target == friend)
        .count();
    ctx.check_limit(SocialLimitName::ChatPending, pending)
        .map_err(ChatError::limited)?;
    let now = ctx.options.clock.now();
    // the id source is random in production and device-scoped in deterministic worlds.
    let seed = ctx.options.ids.next("chat-message");
    let nonce = id(ctx.options.signer.key(), &seed)?;
    let id = id(me, &nonce)?;
    let reply = if let Some(target) = input.reply_to {
        if !hex_id(target) {
            return Err(ChatError::new(
                ChatErrorCode::NotFound,
                "no such chat message",
            ));
        }
        let parent = in_tx!(ctx, |tx| find_message(tx, thread, target).await)?
            .ok_or_else(|| ChatError::new(ChatErrorCode::NotFound, "no such chat message"))?;
        Some(Reply {
            to: target.to_owned(),
            quote: Some(parent.text.chars().take(CHAT_QUOTE_MAX).collect()),
        })
    } else {
        None
    };
    let mut content = ChatContent::text(nonce, now.get(), input.text);
    if let Kind::Text { reply: field, .. } = &mut content.kind {
        *field = reply;
    }
    content.encode()?;
    let mut message = apply::text(thread, &id, me.clone(), &content, now)
        .ok_or(PeerError::Invalid("expected chat text"))?;
    message.status = Some(ChatMessageStatus::Pending);
    ctx.outbox_start().await?;
    let guard = ctx.chat.mutation.lock().await;
    let inserted: Result<(OutboxItem, Vec<String>, bool, usize), PeerError> = in_tx!(ctx, |tx| {
        if find_record(tx, thread, &id).await?.is_some() {
            return Err(PeerError::Invalid("chat message id already exists"));
        }
        let mut record = ChatHistoryEntry {
            message: message.clone(),
            nonce: content.nonce.clone(),
            edit: None,
        };
        let (waiting, evicted) = super::backlog::take_mutations(tx, thread, &id, now).await?;
        let mut mutation_changed = false;
        for event in waiting {
            mutation_changed |= super::receive::apply_mutation(
                tx,
                &mut record,
                &event.scope.sender,
                &event.content,
                now,
            )
            .await?;
        }
        if !put_record(tx, &record).await? {
            return Err(PeerError::Invalid("chat message id already exists"));
        }
        let changed = resolve_replies(tx, thread, &id, now).await?;
        let body = OutBody::Plain {
            conversation: thread.to_owned(),
            content,
        };
        put_out(tx, &id, Some(&body), None, now).await?;
        let item = ctx
            .outbox_insert(
                tx,
                OutboxDraft {
                    id: id.clone(),
                    kind: CHAT_OUTBOX.to_owned(),
                    target: friend.clone(),
                    payload_ref: id.clone(),
                    expires_at: None,
                },
            )
            .await?;
        Ok((item, changed, mutation_changed, evicted))
    });
    drop(guard);
    let (item, changed, reaction_changed, evicted) = inserted.map_err(|error| match error {
        PeerError::LimitReached(limited) => ChatError::limited(limited),
        error => error.into(),
    })?;
    super::backlog::report_evictions(evicted);
    tracing::debug!(message = %id.chars().take(8).collect::<String>(), "chat message queued");
    ctx.chat_emit(ChatEvent::Message {
        thread: thread.to_owned(),
        message: id.clone(),
    });
    for message in changed {
        ctx.chat_emit(ChatEvent::Changed {
            thread: thread.to_owned(),
            message,
        });
    }
    if reaction_changed {
        ctx.chat_emit(ChatEvent::Changed {
            thread: thread.to_owned(),
            message: id.clone(),
        });
    }
    ctx.changed();
    schedule_event(ctx, item);
    Ok(id)
}

fn emit_status(ctx: &Context, thread: String, item: &OutboxItem, status: ChatMessageStatus) {
    ctx.chat_emit(ChatEvent::Status {
        thread,
        message: item.id.clone(),
        status,
    });
    ctx.changed();
}

async fn failed(
    ctx: &Context,
    item: &OutboxItem,
    status: ChatMessageStatus,
) -> Result<(), PeerError> {
    let now = ctx.options.clock.now();
    let text = in_tx!(ctx, |tx| load_out(tx, &item.id).await)?
        .and_then(|(_, body)| body)
        .is_some_and(|body| body.is_text());
    if !text {
        return Ok(());
    }
    let thread = pair_thread(ctx.key(), &item.target)?;
    if retry_write!(ctx, |tx| update_status(
        tx,
        &thread,
        &item.id,
        status,
        &[],
        now
    )
    .await)?
    {
        emit_status(ctx, thread, item, status);
    }
    Ok(())
}

pub(in crate::peer::core) fn watch(core: &PeerCore) {
    super::receive::start(core);
    let ctx = Arc::downgrade(&core.inner);
    let _ = core.outbox().subscribe(Arc::new(move |changed| {
        let item = changed.item;
        if item.kind != CHAT_OUTBOX || item.status != OutboxStatus::Failed {
            return;
        }
        let Some(ctx) = ctx.upgrade() else {
            return;
        };
        let task = Arc::clone(&ctx);
        ctx.tasks.lock().unwrap().spawn_on(
            async move {
                if let Err(error) = failed(&task, &item, ChatMessageStatus::Failed).await {
                    task.finding("chat_status_failed", error);
                }
            },
            &ctx.runtime,
        );
    }));
}

pub(crate) struct ChatOutbox;

/// a restored friend who has not confirmed this identity yet; chat to them only queues.
pub(super) async fn waiting_friend(ctx: &Context, friend: &PeerKey) -> Result<bool, PeerError> {
    #[cfg(feature = "backup")]
    return Ok(ctx.waiting_people().await?.friends.contains(friend));
    #[cfg(not(feature = "backup"))]
    {
        let _ = (ctx, friend);
        Ok(false)
    }
}

/// cancels what was queued for a waiting friend who dropped; each text shows as not sent.
#[cfg(feature = "backup")]
pub(in crate::peer::core) async fn discard_queued(
    ctx: &Context,
    peer: &PeerKey,
) -> Result<(), PeerError> {
    let Some(ctx) = ctx.weak.upgrade() else {
        return Ok(());
    };
    for item in ctx.outbox_active(CHAT_OUTBOX).await? {
        if &item.target != peer {
            continue;
        }
        ctx.outbox_cancel_matching(&item.id, CHAT_OUTBOX, peer)
            .await?;
        failed(&ctx, &item, ChatMessageStatus::Discarded).await?;
    }
    Ok(())
}

#[async_trait]
impl OutboxHandler for ChatOutbox {
    async fn send(&self, ctx: &Context, item: &OutboxItem) -> OutboxDelivery {
        let Some(chat) = ctx.options.chat.as_ref() else {
            return OutboxDelivery::Retry("chat has no seal".into());
        };
        // nothing reaches the wire, not even a seal sync, until a restored friend confirms.
        match waiting_friend(ctx, &item.target).await {
            Ok(false) => {}
            Ok(true) => return OutboxDelivery::Retry("waiting for confirmation".into()),
            Err(error) => return OutboxDelivery::Retry(error.to_string()),
        }
        #[cfg(feature = "seal")]
        crate::peer::core::sealed::sync(ctx, &item.target).await;
        match carry(ctx, chat, item).await {
            Ok(delivery) => delivery,
            Err(error) => OutboxDelivery::Retry(error.to_string()),
        }
    }
}

async fn carry(
    ctx: &Context,
    chat: &PeerChatOptions,
    item: &OutboxItem,
) -> Result<OutboxDelivery, PeerError> {
    let now = ctx.options.clock.now();
    let id = &item.id;
    let thread = pair_thread(ctx.key(), &item.target)?;
    let guard = ctx.chat.mutation.lock().await;
    let Some((mut row, body)) = in_tx!(ctx, |tx| load_out(tx, id).await)? else {
        return Ok(OutboxDelivery::Fail(
            "the chat outbox content is missing".into(),
        ));
    };
    let (waiting, text) = match body {
        None => return Ok(OutboxDelivery::Accepted),
        Some(OutBody::Sealed { items, text }) => (
            items
                .into_iter()
                .map(TryInto::try_into)
                .collect::<Result<Vec<_>, PeerError>>()?,
            text,
        ),
        Some(OutBody::Plain {
            conversation,
            content,
        }) => {
            if conversation != thread {
                return Err(PeerError::Invalid(
                    "chat outbox conversation does not match its audience",
                ));
            }
            let text = matches!(content.kind, Kind::Text { .. });
            let content = content.encode()?;
            let items = match chat
                .seal
                .seal(&item.target, CHAT_CONTENT_TYPE, &content, now)
                .await
            {
                Ok(items) => items,
                Err(reason) => return Ok(OutboxDelivery::Retry(reason)),
            };
            let body = OutBody::sealed(&items, text);
            row = retry_write!(ctx, |tx| put_out(tx, id, Some(&body), Some(&row), now)
                .await)?;
            (items, text)
        }
    };
    drop(guard);
    let Some(carrier) = carrier(ctx, chat) else {
        return Ok(OutboxDelivery::Retry("chat has no carrier".into()));
    };
    let mut queue = VecDeque::from(waiting);
    // the recipient's devices that took an item; one counts once it took every item for it.
    let mut reached = std::collections::BTreeSet::new();
    // the apps whose relay holds an item for the recipient.
    let mut held = Vec::new();
    let mut refused = None;
    while let Some(envelope) = queue.pop_front() {
        let receipt = carrier.deliver(&envelope).await;
        let released = chat.seal.acked(envelope.out, receipt.clone(), now).await;
        match receipt {
            Ok(receipt) if envelope.to == item.target => match receipt {
                CarrierReceipt::Delivered => {
                    reached.insert(envelope.device.clone());
                }
                CarrierReceipt::Held(apps) => held.extend(apps),
            },
            Ok(_) => {}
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
    let recipient_delivered = reached
        .iter()
        .any(|device| queue.iter().all(|left| &left.device != device));
    if let Some(reason) = refused {
        let body = OutBody::sealed(queue.make_contiguous(), text);
        let status = if recipient_delivered {
            ChatMessageStatus::Delivered
        } else {
            ChatMessageStatus::Pending
        };
        let changed = retry_write!(ctx, |tx| {
            put_out(tx, id, Some(&body), Some(&row), now).await?;
            if text && (recipient_delivered || !held.is_empty()) {
                update_status(tx, &thread, id, status, &held, now).await
            } else {
                Ok(false)
            }
        })?;
        if changed && recipient_delivered {
            emit_status(ctx, thread, item, ChatMessageStatus::Delivered);
        }
        return Ok(OutboxDelivery::Retry(reason));
    }
    let status = if recipient_delivered {
        ChatMessageStatus::Delivered
    } else {
        ChatMessageStatus::Sent
    };
    let changed: Result<bool, PeerError> = retry_write!(ctx, |tx| {
        put_out(tx, id, None, Some(&row), now).await?;
        if text {
            update_status(tx, &thread, id, status, &held, now).await
        } else {
            Ok(false)
        }
    });
    if changed? {
        emit_status(ctx, thread, item, status);
    }
    Ok(OutboxDelivery::Accepted)
}

async fn update_status(
    tx: &mut dyn SocialTransaction,
    thread: &str,
    id: &str,
    status: ChatMessageStatus,
    held: &[String],
    now: UnixMillis,
) -> Result<bool, PeerError> {
    let Some(row) = find_record(tx, thread, id)
        .await?
        .filter(|row| row.message.deleted.is_none())
    else {
        return Ok(false);
    };
    if recipient_read(tx, thread).await?.is_some_and(|read| {
        super::apply::cursor_key(read.at, &read.id)
            >= super::apply::cursor_key(row.message.sent_at, id)
    }) {
        return Ok(false);
    }
    put_status(tx, id, status, held, now).await
}

fn carrier(ctx: &Context, chat: &PeerChatOptions) -> Option<Arc<dyn CiphertextCarrier>> {
    #[cfg(feature = "seal")]
    let wire = Some(crate::peer::core::sealed::carrier(ctx));
    #[cfg(not(feature = "seal"))]
    let wire = {
        let _ = ctx;
        None
    };
    chat.carrier.clone().or(wire)
}

/// gives seal-generated replies to the carrier, and hands each outcome back to the seal.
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
