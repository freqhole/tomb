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
    content::{id, pair_thread, parse, Kind, Parsed},
    friend_check,
    records::{find_message, put_message, remember_quote, resolve_replies},
    send::{carry_all, ensure_pair},
    ChatError, ChatErrorCode, ChatEvent, Ciphertext, OpenedChat, CHAT_CONTENT_TYPE,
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
    for item in opened.chats {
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
    carry_all(ctx, chat, opened.carry).await;
    Ok(opened.taken)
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

async fn apply_parsed(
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
    let guard = ctx.chat.mutation.lock().await;
    if let Some(target) = content.kind.target(&scope.sender)? {
        let ignored = own && matches!(content.kind, Kind::Read { .. });
        let is_reaction = matches!(content.kind, Kind::React { .. });
        let thread = scope.conversation.clone();
        let result: Result<(usize, bool, bool), PeerError> = in_tx!(ctx, |tx| {
            let (evicted, changed, waiting) = if ignored {
                (0, false, false)
            } else if is_reaction && find_message(tx, &thread, &target).await?.is_some() {
                (
                    0,
                    super::reaction::apply(tx, &thread, &target, &scope.sender, &content, now)
                        .await?,
                    false,
                )
            } else {
                let item = Waiting {
                    scope,
                    id: message_id,
                    target: target.clone(),
                    content,
                };
                (backlog::keep_waiting(tx, &item, now).await?, false, true)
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
            ctx.chat_emit(ChatEvent::Changed {
                thread,
                message: target,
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
    let message = apply::text(thread, &message_id, scope.sender, &content, now)
        .ok_or(PeerError::Invalid("expected chat text"))?;
    let notification_guard = ctx.notification_guard().await;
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
        let inserted = available && put_message(tx, &message).await?;
        let (changed, reaction_changed, evicted) = if inserted {
            if let Kind::Text { reply, .. } = &content.kind {
                remember_quote(tx, thread, &message_id, reply.as_ref(), now).await?;
            }
            let changed = resolve_replies(tx, thread, &message_id, now).await?;
            let (waiting, evicted) = backlog::take_reactions(tx, thread, &message_id, now).await?;
            let mut reaction_changed = false;
            for item in waiting {
                reaction_changed |= super::reaction::apply(
                    tx,
                    thread,
                    &message_id,
                    &item.scope.sender,
                    &item.content,
                    now,
                )
                .await?;
            }
            (changed, reaction_changed, evicted)
        } else {
            (Vec::new(), false, 0)
        };
        let read = if inserted && !own && focused {
            write_chat_read(tx, ctx.options.signer.key(), thread, &message.cursor(), now).await?
        } else {
            None
        };
        if let Some(row) = replay {
            backlog::clear(tx, row, now).await?;
        }
        Ok((inserted, read, changed, reaction_changed, evicted))
    });
    drop(guard);
    drop(notification_guard);
    let (inserted, read, changed, reaction_changed, evicted) = stored?;
    backlog::report_evictions(evicted);
    if !inserted {
        return Ok(());
    }
    if let Some(read) = read {
        ctx.queue_sync(vec![read]);
    }
    if !own && !focused && !muted && replay.is_none() {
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
    ctx.chat_emit(ChatEvent::Message {
        thread: scope.conversation.clone(),
        message: message_id,
    });
    for message in changed {
        ctx.chat_emit(ChatEvent::Changed {
            thread: scope.conversation.clone(),
            message,
        });
    }
    if reaction_changed {
        ctx.chat_emit(ChatEvent::Changed {
            thread: scope.conversation.clone(),
            message: message.id,
        });
    }
    ctx.changed();
    Ok(())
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
