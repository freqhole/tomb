//! paged history and synced read and mute state.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use zod_gen_derive::ZodSchema;

use crate::social::{
    OrderedCursor, OrderedPage, SocialLimitName, SocialTransaction, ORDERED_PAGE_MAX,
};

use super::{
    apply::cursor_key,
    content::{friendship_id, pair_thread},
    records::{
        clear_history, latest_record, latest_visible, list_threads, load_thread, page_messages,
        put_record, ChatHistoryEntry,
    },
    ChatCursor, ChatError, ChatErrorCode, ChatEvent, ChatPage, Context, PeerChat, PeerChatSnapshot,
    PeerError, SealStatus, StoredChatMessage, ThreadSummary, CHAT_UNREAD_SCAN,
    FRIENDSHIP_CONTENT_TYPE,
};
use crate::{identity::PeerKey, social::UnixMillis};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[serde(deny_unknown_fields)]
#[non_exhaustive]
pub struct ChatReply {
    pub to: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quote: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<ChatReplyState>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[serde(deny_unknown_fields)]
#[non_exhaustive]
pub struct ChatReaction {
    pub key: String,
    pub by: Vec<crate::identity::PeerKey>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[non_exhaustive]
pub enum ChatReplyState {
    #[serde(rename = "held")]
    Held,
    #[serde(rename = "missing")]
    Missing,
    #[serde(rename = "deleted")]
    Deleted,
}

#[derive(Debug, Clone, Copy)]
#[non_exhaustive]
pub struct ChatSendInput<'a> {
    pub text: &'a str,
    pub reply_to: Option<&'a str>,
}

impl<'a> ChatSendInput<'a> {
    pub fn new(text: &'a str) -> Self {
        Self {
            text,
            reply_to: None,
        }
    }

    pub fn with_reply_to(mut self, reply_to: &'a str) -> Self {
        self.reply_to = Some(reply_to);
        self
    }
}

impl<'a> From<&'a str> for ChatSendInput<'a> {
    fn from(text: &'a str) -> Self {
        Self::new(text)
    }
}

impl<'a> From<&'a String> for ChatSendInput<'a> {
    fn from(text: &'a String) -> Self {
        Self::new(text)
    }
}

async fn summaries(
    ctx: &Context,
    tx: &mut dyn SocialTransaction,
    reads: &HashMap<String, OrderedCursor>,
    mutes: &HashMap<String, bool>,
) -> Result<Vec<ThreadSummary>, PeerError> {
    let mut threads = Vec::new();
    for body in list_threads(tx, ctx.key()).await? {
        let id = body.thread_id;
        let last_message = latest_visible(tx, &id).await?;
        let read_up_to = reads.get(&id).cloned();
        // old clear fences must not consume the entire unread window before newer messages.
        let unread = page_messages(
            tx,
            &id,
            &OrderedPage::Before {
                cursor: None,
                limit: CHAT_UNREAD_SCAN,
            },
        )
        .await?;
        threads.push(ThreadSummary {
            members: body
                .members
                .into_iter()
                .filter(|key| key != ctx.key())
                .collect(),
            created_at: body.created_at,
            last_activity_at: last_message.as_ref().map_or(body.created_at, |m| m.sent_at),
            unread: unread
                .iter()
                .filter(|message| {
                    message.author != *ctx.key()
                        && message.deleted.is_none()
                        && read_up_to.as_ref().is_none_or(|read| {
                            cursor_key(message.sent_at, &message.id) > cursor_key(read.at, &read.id)
                        })
                })
                .count(),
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

pub(super) async fn known_thread(ctx: &Context, thread: &str) -> Result<(), ChatError> {
    match read_page(ctx, thread, None).await? {
        Some(_) => Ok(()),
        None => Err(ChatError::not_found()),
    }
}

impl Context {
    /// clears the conversation with a removed friend up to `until`, as a sibling's removal asked.
    pub(in crate::peer::core) async fn clear_chat_until(
        &self,
        thread: &str,
        until: UnixMillis,
    ) -> Result<(), PeerError> {
        let notifications = self.notification_guard().await;
        let mutation = self.chat.mutation.lock().await;
        let now = self.options.clock.now();
        let messages = in_tx!(self, |tx| {
            if load_thread(tx, thread).await?.is_none() {
                return Ok(Vec::new());
            }
            clear_history(tx, thread, now, Some(until.get())).await
        })?;
        let notices = self.clear_chat_notices(thread);
        drop(notifications);
        drop(mutation);
        if notices || !messages.is_empty() {
            for message in messages {
                self.chat_emit(ChatEvent::Changed {
                    thread: thread.to_owned(),
                    message,
                });
            }
            self.changed();
        }
        Ok(())
    }

    /// on removal: clears the conversation (and tells this identity's other devices) when
    /// `delete`, otherwise marks where the friendship ended.
    pub(in crate::peer::core) async fn end_conversation(
        &self,
        peer: &PeerKey,
        delete: bool,
        at: UnixMillis,
    ) -> Result<(), PeerError> {
        if !delete {
            return self.friendship_line_at(peer, "ended", at).await;
        }
        let thread = pair_thread(self.key(), peer)?;
        self.clear_chat_until(&thread, at).await?;
        if self.options.devices.is_some() {
            self.write_chat_clear(&thread, at).await?;
        }
        Ok(())
    }

    /// a quiet local line (`ended` or `again`) in the conversation with `peer`, only when the
    /// conversation still shows something and its last line is not already this one.
    pub(in crate::peer::core) async fn friendship_line(
        &self,
        peer: &PeerKey,
        text: &'static str,
    ) -> Result<(), PeerError> {
        self.friendship_line_at(peer, text, self.options.clock.now())
            .await
    }

    pub(in crate::peer::core) async fn friendship_line_at(
        &self,
        peer: &PeerKey,
        text: &'static str,
        now: UnixMillis,
    ) -> Result<(), PeerError> {
        let thread = pair_thread(self.key(), peer)?;
        let id = friendship_id(&thread, text, now);
        let mutation = self.chat.mutation.lock().await;
        let written = in_tx!(self, |tx| {
            let last =
                latest_record(tx, &thread, |record| record.message.deleted.is_none()).await?;
            if last.as_ref().is_none_or(|record| {
                record.message.content_type == FRIENDSHIP_CONTENT_TYPE
                    && record.message.text == text
            }) {
                return Ok(false);
            }
            let mut message =
                StoredChatMessage::new(&id, &thread, self.key().clone(), now.get(), text);
            message.content_type = FRIENDSHIP_CONTENT_TYPE.to_owned();
            put_record(
                tx,
                &ChatHistoryEntry {
                    message,
                    nonce: id.clone(),
                    edit: None,
                },
            )
            .await
        })?;
        drop(mutation);
        if written {
            self.chat_emit(ChatEvent::Message {
                thread,
                message: id,
            });
            self.changed();
        }
        Ok(())
    }

    pub(in crate::peer::core) async fn mark_viewed_thread(
        &self,
        thread: &str,
    ) -> Result<(), PeerError> {
        let message: Option<StoredChatMessage> = in_tx!(self, |tx| {
            if load_thread(tx, thread).await?.is_some() {
                latest_visible(tx, thread).await
            } else {
                Ok(None)
            }
        })?;
        if let Some(message) = message {
            if let Some(row) = self.write_chat_read(thread, &message.cursor()).await? {
                self.queue_sync(vec![row]);
                self.changed();
                super::send::queue_local_read(self, thread).await;
            }
        }
        Ok(())
    }
}

impl PeerChat<'_> {
    /// erases stored content on this device, retaining only history fences.
    pub async fn clear(&self, thread: &str) -> Result<(), ChatError> {
        let ctx = self.0;
        let notifications = ctx.notification_guard().await;
        let mutation = ctx.chat.mutation.lock().await;
        let now = ctx.options.clock.now();
        let messages = in_tx!(ctx, |tx| {
            if !load_thread(tx, thread)
                .await?
                .is_some_and(|row| row.members.contains(ctx.key()))
            {
                return Err(ChatError::not_found());
            }
            Ok(clear_history(tx, thread, now, None).await?)
        })?;
        let notices = ctx.clear_chat_notices(thread);
        drop(notifications);
        drop(mutation);
        if notices || !messages.is_empty() {
            for message in messages {
                ctx.chat_emit(ChatEvent::Changed {
                    thread: thread.to_owned(),
                    message,
                });
            }
            ctx.changed();
        }
        Ok(())
    }

    /// every thread, the most recent activity first, at most `chatThreads` of them.
    pub async fn threads(&self) -> Result<Vec<ThreadSummary>, ChatError> {
        let ctx = self.0;
        let reads = ctx.chat_reads().await?;
        let mutes = ctx.chat_mutes().await?;
        let mut tx = ctx.options.store.begin().await.map_err(PeerError::from)?;
        let found = summaries(ctx, tx.as_mut(), &reads, &mutes).await;
        tx.rollback().await;
        let mut threads = found?;
        threads.sort_by(|a, b| (b.last_activity_at, &a.id).cmp(&(a.last_activity_at, &a.id)));
        threads.truncate(ctx.options.limits.get(SocialLimitName::ChatThreads));
        Ok(threads)
    }

    pub(in crate::peer::core) async fn snapshot(&self) -> Result<PeerChatSnapshot, PeerError> {
        let threads = self
            .threads()
            .await
            .map_err(|_| PeerError::Invalid("chat threads could not be read"))?;
        let chat = self.0.options.chat.as_ref();
        Ok(PeerChatSnapshot {
            unread_total: threads.iter().map(|thread| thread.unread).sum(),
            seal_status: if chat.is_some() {
                SealStatus::Ready
            } else {
                SealStatus::Unavailable
            },
            sealed: match chat {
                Some(chat) => chat.seal.threads().await,
                None => Vec::new(),
            },
            threads,
        })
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
            super::send::queue_local_read(ctx, thread).await;
        }
        Ok(())
    }

    /// changes whether this thread alerts; the setting syncs to sibling devices.
    pub async fn mute(&self, thread: &str, on: bool) -> Result<(), ChatError> {
        known_thread(self.0, thread).await?;
        self.0.write_chat_mute(thread, on).await?;
        Ok(())
    }
}
