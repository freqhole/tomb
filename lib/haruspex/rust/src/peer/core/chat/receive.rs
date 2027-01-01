//! takes only authenticated seal output; routing and author never come from the content body.

use crate::{
    identity::signing::{base64url_decode, base64url_encode},
    peer::core::{
        devices::sync::write_chat_read,
        notifications::{entry, person},
        Context, PeerError,
    },
    social::{OpaqueSocialRecord, SocialLimitName, UnixMillis},
};

use super::{
    apply,
    backlog::{self, Scope, Unknown, Waiting},
    content::{id, pair_thread, parse, ChatContent, Kind, Parsed},
    friend_check,
    records::{
        clear_marks, find_record, put_recipient_read, put_record, remember_quote, replace_message,
        resolve_replies, ChatHistoryEntry,
    },
    send::{carry_all, ensure_pair, queue_local_read},
    ChatDeleteScope, ChatError, ChatErrorCode, ChatEvent, ChatMessageStatus, Ciphertext,
    OpenedChat, PeerChatOptions, SealOutput, CHAT_CONTENT_TYPE,
};

const VERSION: &str = env!("CARGO_PKG_VERSION");

pub(super) fn start(core: &super::PeerCore) {
    let ctx = &core.inner;
    if ctx.options.chat.is_some() {
        let weak = std::sync::Arc::downgrade(ctx);
        ctx.tasks.lock().unwrap().spawn_on(
            async move {
                if let Some(ctx) = weak.upgrade() {
                    if let Err(error) = replay_unknown(&ctx, &reader_version(&ctx), parse).await {
                        ctx.finding("chat_unknown_replay_failed", error);
                    }
                }
            },
            &ctx.runtime,
        );
    }
}

pub(in crate::peer::core) async fn receive(
    ctx: &Context,
    sealed: &Ciphertext,
) -> Result<bool, ChatError> {
    let chat = ctx
        .options
        .chat
        .as_ref()
        .ok_or_else(ChatError::unavailable)?;
    let now = ctx.options.clock.now();
    let opened = chat.seal.open(sealed, now).await;
    settle(ctx, chat, SealOutput::new(opened.chats, opened.carry), now).await?;
    Ok(opened.taken)
}

/// applies the chats a seal call opened and carries what it puts.
pub(in crate::peer::core) async fn settle(
    ctx: &Context,
    chat: &PeerChatOptions,
    output: SealOutput,
    now: UnixMillis,
) -> Result<(), ChatError> {
    for item in output.chats {
        if item.content_type != CHAT_CONTENT_TYPE {
            continue;
        }
        if let Some(scope) = authorize(ctx, item).await? {
            let (scope, body) = scope;
            match parse(&body, text_max(ctx)) {
                Parsed::Unknown => {
                    // newer versions need not have a readable nonce; dedupe those by raw body.
                    let nonce = super::content::nonce(&body);
                    let item = Unknown {
                        id: id(&scope.sender, &nonce)?,
                        scope,
                        bytes: body.len(),
                        body: base64url_encode(&body),
                        version: reader_version(ctx),
                    };
                    let evicted = in_tx!(ctx, |tx| backlog::keep_unknown(tx, &item, now).await)?;
                    backlog::report_evictions(evicted);
                    ctx.chat
                        .expiry
                        .arm(ctx, now.get() + backlog::CHAT_UNKNOWN_MS);
                }
                parsed => apply_parsed(ctx, scope, parsed, now, None).await?,
            }
        }
    }
    carry_all(ctx, chat, output.carry).await;
    Ok(())
}

fn text_max(ctx: &Context) -> usize {
    ctx.options.limits.get(SocialLimitName::ChatText)
}

fn reader_version(ctx: &Context) -> String {
    ctx.options.agent.as_ref().map_or_else(
        || VERSION.to_owned(),
        |agent| format!("{}@{}/{VERSION}", agent.name(), agent.version()),
    )
}

async fn authorize(ctx: &Context, item: OpenedChat) -> Result<Option<(Scope, Vec<u8>)>, ChatError> {
    if item.peer == *ctx.key() || (item.sender != item.peer && item.sender != *ctx.key()) {
        tracing::debug!("dropped chat content outside its sealed pair");
        return Ok(None);
    }
    match friend_check(ctx, &item.peer).await {
        Ok(()) => {}
        Err(error)
            if matches!(
                error.code,
                ChatErrorCode::NotAFriend | ChatErrorCode::Blocked
            ) =>
        {
            tracing::debug!("dropped chat content from an unauthorized peer");
            return Ok(None);
        }
        Err(error) => return Err(error),
    }
    let conversation = pair_thread(ctx.key(), &item.peer)?;
    Ok(Some((
        Scope {
            sender: item.sender,
            peer: item.peer,
            conversation,
        },
        item.body,
    )))
}

pub(super) async fn apply_parsed(
    ctx: &Context,
    scope: Scope,
    parsed: Parsed,
    now: UnixMillis,
    replay: Option<&OpaqueSocialRecord>,
) -> Result<(), ChatError> {
    let Parsed::Known(content) = parsed else {
        tracing::debug!(count = 1, "dropped invalid chat content");
        if let Some(row) = replay {
            in_tx!(ctx, |tx| backlog::clear(tx, row, now).await)?;
        }
        return Ok(());
    };
    tracing::debug!("chat content accepted");
    let message_id = id(&scope.sender, &content.nonce)?;
    let own = scope.sender == *ctx.key();
    if let Some(target) = content.kind.target(&scope.sender)? {
        let guard = ctx.chat.mutation.lock().await;
        let receipt = matches!(content.kind, Kind::Read { .. });
        let thread = scope.conversation.clone();
        let result: Result<(usize, bool, bool), PeerError> = in_tx!(ctx, |tx| {
            let (evicted, changed, waiting) = if receipt {
                let mut changed = false;
                if !own {
                    if let Some(record) = find_record(tx, &thread, &target).await? {
                        if record.message.author == *ctx.key()
                            && (record.message.status.is_some() || record.message.deleted.is_some())
                        {
                            changed = put_recipient_read(tx, &thread, record.message.cursor(), now)
                                .await?;
                        }
                    }
                }
                (0, changed, false)
            } else {
                if let Some(mut record) = find_record(tx, &thread, &target).await? {
                    let changed =
                        apply_mutation(tx, &mut record, &scope.sender, &content, now).await?;
                    if changed
                        && matches!(&content.kind, Kind::Edit { .. } | Kind::Delete { .. })
                        && !replace_message(tx, &record).await?
                    {
                        return Err(PeerError::Invalid(
                            "chat message disappeared during mutation",
                        ));
                    }
                    (0, changed, false)
                } else {
                    let item = Waiting {
                        scope,
                        id: message_id,
                        target: target.clone(),
                        content,
                    };
                    (backlog::keep_waiting(tx, &item, now).await?, false, true)
                }
            };
            if let Some(row) = replay {
                backlog::clear(tx, row, now).await?;
            }
            Ok((evicted, changed, waiting))
        });
        drop(guard);
        let (evicted, changed, waiting) = result?;
        backlog::report_evictions(evicted);
        if changed {
            ctx.chat_emit(if receipt {
                ChatEvent::Status {
                    thread,
                    message: target,
                    status: ChatMessageStatus::Read,
                }
            } else {
                ChatEvent::Changed {
                    thread,
                    message: target,
                }
            });
            ctx.changed();
        }
        if waiting {
            ctx.chat
                .expiry
                .arm(ctx, now.get() + backlog::CHAT_WAITING_MS);
        }
        return Ok(());
    }
    let thread = &scope.conversation;
    let mut message = apply::text(thread, &message_id, scope.sender, &content, now)
        .ok_or(PeerError::Invalid("expected chat text"))?;
    let notification_guard = ctx.notification_guard().await;
    let guard = ctx.chat.mutation.lock().await;
    let viewing = ctx.notification_context();
    let focused = viewing.focused && viewing.thread.as_ref() == Some(thread);
    let muted = !own
        && !focused
        && replay.is_none()
        && ctx
            .chat_mutes()
            .await?
            .get(thread)
            .copied()
            .unwrap_or(false);
    let stored: Result<_, ChatError> = in_tx!(ctx, |tx| {
        let available = match ensure_pair(ctx, tx, thread, &scope.peer, message.sent_at).await {
            Ok(()) => true,
            Err(error) if error.code == ChatErrorCode::LimitReached => {
                tracing::debug!(count = 1, "dropped chat content at the thread limit");
                false
            }
            Err(error) => return Err(error),
        };
        let mut mutation_changed = false;
        let mut evicted = 0;
        let mut changed = Vec::new();
        let mut inserted = false;
        if available && find_record(tx, thread, &message_id).await?.is_none() {
            let mut record = ChatHistoryEntry {
                message: message.clone(),
                nonce: content.nonce.clone(),
                edit: None,
            };
            let (waiting, waiting_evicted) =
                backlog::take_mutations(tx, thread, &message_id, now).await?;
            evicted += waiting_evicted;
            for item in waiting {
                mutation_changed |=
                    apply_mutation(tx, &mut record, &item.scope.sender, &item.content, now).await?;
            }
            if record.message.deleted.is_none() {
                if let Kind::Text { reply, .. } = &content.kind {
                    remember_quote(tx, thread, &message_id, reply.as_ref(), now).await?;
                }
            }
            inserted = put_record(tx, &record).await?;
            if inserted {
                message.clone_from(&record.message);
                changed = resolve_replies(tx, thread, &message_id, now).await?;
            }
        }
        let read = if inserted && message.deleted.is_none() && !own && focused {
            write_chat_read(tx, ctx.options.signer.key(), thread, &message.cursor(), now).await?
        } else {
            None
        };
        if let Some(row) = replay {
            backlog::clear(tx, row, now).await?;
        }
        Ok((inserted, read, changed, mutation_changed, evicted))
    });
    drop(guard);
    let (inserted, read, changed, mutation_changed, evicted) = stored?;
    backlog::report_evictions(evicted);
    if !inserted {
        return Ok(());
    }
    if let Some(read) = read {
        ctx.queue_sync(vec![read]);
        queue_local_read(ctx, thread).await;
    }
    if message.deleted.is_none() && !own && !focused && !muted && replay.is_none() {
        let mut row = entry(
            "chat-message",
            &message.id,
            now.get(),
            Some(person(&message.author, None)),
            "inbox-notification-chat-preview",
        );
        row.target.id.clone_from(thread);
        row.summary
            .values
            .insert("text".to_owned(), serde_json::json!(message.text));
        if viewing.focused {
            ctx.chat_sound(&row).await?;
        } else {
            ctx.add_inbox_entry(row);
        }
    }
    drop(notification_guard);
    let tombstoned = message.deleted.is_some();
    if tombstoned {
        ctx.chat_emit(ChatEvent::Changed {
            thread: scope.conversation.clone(),
            message: message_id.clone(),
        });
    } else {
        ctx.chat_emit(ChatEvent::Message {
            thread: scope.conversation.clone(),
            message: message_id.clone(),
        });
    }
    for message in changed {
        ctx.chat_emit(ChatEvent::Changed {
            thread: scope.conversation.clone(),
            message,
        });
    }
    if mutation_changed && !tombstoned {
        ctx.chat_emit(ChatEvent::Changed {
            thread: scope.conversation.clone(),
            message: message.id.clone(),
        });
    }
    ctx.changed();
    Ok(())
}

pub(super) async fn apply_mutation(
    tx: &mut dyn crate::social::SocialTransaction,
    record: &mut ChatHistoryEntry,
    sender: &crate::identity::PeerKey,
    content: &ChatContent,
    now: UnixMillis,
) -> Result<bool, PeerError> {
    let thread = record.message.thread_id.clone();
    let target = record.message.id.clone();
    match &content.kind {
        Kind::React { .. } if record.message.deleted.is_none() => {
            super::reaction::apply(tx, &thread, &target, sender, content, now).await
        }
        Kind::Edit { .. } => apply::edit(&mut record.message, &mut record.edit, sender, content),
        Kind::Delete { .. } => {
            let changed = apply::delete(
                &mut record.message,
                sender,
                content,
                content.at,
                ChatDeleteScope::Everyone,
            )?;
            if changed {
                record.edit = None;
                clear_marks(tx, &target, now).await?;
                let _ = backlog::discard_target(tx, &thread, &target, now).await?;
            }
            Ok(changed)
        }
        _ => Ok(false),
    }
}

async fn replay_unknown(
    ctx: &Context,
    version: &str,
    parser: impl Fn(&[u8], usize) -> Parsed,
) -> Result<(), ChatError> {
    let now = ctx.options.clock.now();
    for (row, item) in backlog::sweep(ctx)
        .await?
        .into_iter()
        .filter(|(_, item)| item.version != version)
    {
        let body = base64url_decode(&item.body)
            .filter(|body| body.len() == item.bytes)
            .ok_or_else(|| super::records::corrupt(row.id.as_str(), "invalid kept chat content"))?;
        let opened = OpenedChat::new(
            item.scope.sender.clone(),
            item.scope.peer.clone(),
            CHAT_CONTENT_TYPE.to_owned(),
            body,
        );
        let Some((scope, body)) = authorize(ctx, opened).await? else {
            in_tx!(ctx, |tx| backlog::clear(tx, &row, now).await)?;
            continue;
        };
        if scope != item.scope {
            return Err(
                super::records::corrupt(row.id.as_str(), "kept chat conversation changed").into(),
            );
        }
        match parser(&body, text_max(ctx)) {
            Parsed::Unknown => in_tx!(ctx, |tx| backlog::mark_checked(tx, &row, item, version)
                .await)?,
            parsed => apply_parsed(ctx, scope, parsed, now, Some(&row)).await?,
        }
    }
    Ok(())
}

#[cfg(feature = "test-utils")]
impl super::PeerChat<'_> {
    pub(crate) async fn upgrade_for_scenario(&self) -> Result<(), ChatError> {
        replay_unknown(self.0, "scenario-upgrade", |body, max| {
            if let Ok(mut value) = serde_json::from_slice::<serde_json::Value>(body) {
                if value.get("kind").and_then(serde_json::Value::as_str) == Some("future-text") {
                    value["kind"] = serde_json::json!("text");
                    if let Ok(bytes) = serde_json::to_vec(&value) {
                        return parse(&bytes, max);
                    }
                }
            }
            parse(body, max)
        })
        .await
    }

    pub(crate) async fn backlog_for_scenario(
        &self,
    ) -> Result<(usize, std::collections::BTreeMap<String, usize>), PeerError> {
        in_tx!(self.0, |tx| backlog::scenario_counts(tx).await)
    }
}
