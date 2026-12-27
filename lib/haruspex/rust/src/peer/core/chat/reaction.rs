//! reaction registers, their page projection, and local sends.

use std::{collections::BTreeMap, sync::Arc};

use crate::{
    identity::PeerKey,
    peer::core::{
        outbox::{OutboxDraft, OutboxItem},
        PeerError,
    },
    social::{SocialLimitName, SocialTransaction, UnixMillis},
};

use super::{
    apply::{self, ReactionRegister},
    content::{
        hex_id, id, pair_thread, valid_reaction_key, ChatContent, Kind, CHAT_REACTIONS_PER_SENDER,
        CHAT_REGISTERS_PER_SENDER,
    },
    friend_check,
    history::known_thread,
    records::{
        find_message, load_marks, load_out, load_thread, put_marks, put_out, Marks, OutBody,
    },
    send::CHAT_OUTBOX,
    ChatError, ChatErrorCode, ChatEvent, ChatReaction, PeerChat,
};

pub(super) fn project(registers: &[ReactionRegister]) -> Result<Vec<ChatReaction>, PeerError> {
    let mut keys = BTreeMap::<String, BTreeMap<String, PeerKey>>::new();
    for register in registers.iter().filter(|register| register.on) {
        let sender = register
            .sender
            .canonical_text()
            .map_err(|_| PeerError::Invalid("invalid reaction sender"))?;
        keys.entry(register.key.clone())
            .or_default()
            .insert(sender, register.sender.clone());
    }
    Ok(keys
        .into_iter()
        .map(|(key, by)| ChatReaction {
            key,
            by: by.into_values().collect(),
        })
        .collect())
}

pub(super) async fn apply(
    tx: &mut dyn SocialTransaction,
    thread: &str,
    target: &str,
    sender: &PeerKey,
    content: &ChatContent,
    now: UnixMillis,
) -> Result<bool, PeerError> {
    let previous = load_marks(tx, target).await?;
    let (mut marks, row) = previous.map_or_else(
        || (Marks::default(), None),
        |(marks, row)| (marks, Some(row)),
    );
    if !apply::reaction(
        marks.reactions.entry(thread.to_owned()).or_default(),
        sender,
        content,
    ) {
        return Ok(false);
    }
    put_marks(tx, target, &marks, row.as_ref(), now).await?;
    Ok(true)
}

impl PeerChat<'_> {
    /// sets this identity's reaction on a held message.
    pub async fn react(
        &self,
        thread: &str,
        message: &str,
        key: &str,
        on: bool,
    ) -> Result<(), ChatError> {
        let ctx = self.0;
        known_thread(ctx, thread).await?;
        if !valid_reaction_key(key) {
            return Err(ChatError::new(
                ChatErrorCode::InvalidReaction,
                "invalid reaction key",
            ));
        }
        if !hex_id(message) {
            return Err(ChatError::new(
                ChatErrorCode::NotFound,
                "no such chat message",
            ));
        }
        if ctx.options.chat.is_none() {
            return Err(ChatError::unavailable());
        }
        let record =
            in_tx!(ctx, |tx| load_thread(tx, thread).await)?.ok_or_else(ChatError::not_found)?;
        let friend = record
            .pair_peer(ctx.key())
            .ok_or_else(ChatError::not_found)?
            .clone();
        if pair_thread(ctx.key(), &friend)? != thread {
            return Err(ChatError::not_found());
        }
        friend_check(ctx, &friend).await?;
        ctx.outbox_start().await?;
        let _guard = ctx.chat.mutation.lock().await;
        let active = ctx.outbox_active(CHAT_OUTBOX).await?;
        let now = ctx.options.clock.now();
        let seed = ctx.options.ids.next("chat-message");
        let nonce = id(ctx.options.signer.key(), &seed)?;
        let item_id = id(ctx.key(), &nonce)?;
        let item: Option<OutboxItem> = in_tx!(ctx, |tx| {
            if find_message(tx, thread, message).await?.is_none() {
                return Err(ChatError::new(
                    ChatErrorCode::NotFound,
                    "no such chat message",
                ));
            }
            let previous = load_marks(tx, message).await?;
            let (mut marks, row) = previous.map_or_else(
                || (Marks::default(), None),
                |(marks, row)| (marks, Some(row)),
            );
            let registers = marks.reactions.entry(thread.to_owned()).or_default();
            let current = registers
                .iter()
                .find(|r| r.sender == *ctx.key() && r.key == key);
            if current.is_some_and(|r| r.on == on) {
                return Ok(None);
            }
            if on
                && !current.is_some_and(|r| r.on)
                && registers
                    .iter()
                    .filter(|r| r.sender == *ctx.key() && r.on)
                    .count()
                    >= CHAT_REACTIONS_PER_SENDER
            {
                return Err(ChatError::new(
                    ChatErrorCode::LimitReached,
                    "too many active reactions",
                ));
            }
            if current.is_none()
                && registers.iter().filter(|r| r.sender == *ctx.key()).count()
                    >= CHAT_REGISTERS_PER_SENDER
            {
                return Err(ChatError::new(
                    ChatErrorCode::LimitReached,
                    "too many reaction keys",
                ));
            }
            let at = match current {
                Some(r) => {
                    r.at.checked_add(1)
                        .ok_or(PeerError::Invalid("reaction clock overflow"))?
                        .max(now.get())
                }
                None => now.get(),
            };
            UnixMillis::new(at).map_err(PeerError::Invalid)?;
            let content = ChatContent::react(nonce, at, message, key, on);
            content.encode()?;
            let mut replace = None;
            for item in active.iter().filter(|item| item.target == friend) {
                let Some((
                    row,
                    Some(OutBody::Plain {
                        conversation,
                        content: old,
                    }),
                )) = load_out(tx, &item.id).await?
                else {
                    continue;
                };
                if conversation == thread
                    && matches!(&old.kind, Kind::React { to, key: old_key, .. } if to == message && old_key == key)
                {
                    replace = Some((item.clone(), row));
                    break;
                }
            }
            let body = OutBody::Plain {
                conversation: thread.to_owned(),
                content: content.clone(),
            };
            let item = if let Some((item, row)) = replace {
                put_out(tx, &item.id, Some(&body), Some(&row), now).await?;
                item
            } else {
                let pending = active.iter().filter(|item| item.target == friend).count();
                ctx.check_limit(SocialLimitName::ChatPending, pending)
                    .map_err(ChatError::limited)?;
                put_out(tx, &item_id, Some(&body), None, now).await?;
                ctx.outbox_insert(
                    tx,
                    OutboxDraft {
                        id: item_id,
                        kind: CHAT_OUTBOX.to_owned(),
                        target: friend,
                        payload_ref: id(ctx.key(), &content.nonce)?,
                        expires_at: None,
                    },
                )
                .await?
            };
            if !apply::reaction(registers, ctx.key(), &content) {
                return Err(PeerError::Invalid("reaction register was not updated").into());
            }
            put_marks(tx, message, &marks, row.as_ref(), now).await?;
            Ok(Some(item))
        })?;
        if let Some(item) = item {
            ctx.chat_emit(ChatEvent::Changed {
                thread: thread.to_owned(),
                message: message.to_owned(),
            });
            ctx.changed();
            let task = Arc::clone(ctx);
            ctx.tasks.lock().unwrap().spawn_on(
                async move {
                    if let Err(error) = task.outbox_committed(item).await {
                        task.finding("chat_reaction_attempt_failed", error);
                    }
                },
                &ctx.runtime,
            );
        }
        Ok(())
    }
}
