//! pure chat projection; the ordered store owns the text first-write-wins check.

use serde::{Deserialize, Serialize};

use crate::{
    identity::PeerKey,
    social::{OrderedCursor, UnixMillis},
};

use super::{
    content::{id, ChatContent, EditState, Kind, CHAT_EDIT_MAX, CHAT_REGISTERS_PER_SENDER},
    ChatDeleteScope, ChatDeletion, ChatEdited, ChatReply, StoredChatMessage,
};

const CHAT_CLOCK_SKEW_MS: i64 = 120_000;

pub(super) fn cursor_key(at: i64, id: &str) -> (i64, &str) {
    (at, id)
}

pub(super) fn advance_read(held: &mut Option<OrderedCursor>, next: OrderedCursor) -> bool {
    if held
        .as_ref()
        .is_some_and(|held| cursor_key(held.at, &held.id) >= cursor_key(next.at, &next.id))
    {
        return false;
    }
    *held = Some(next);
    true
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ReactionRegister {
    pub(super) sender: PeerKey,
    pub(super) key: String,
    pub(super) on: bool,
    pub(super) at: i64,
    pub(super) nonce: String,
}

pub(super) fn reaction(
    registers: &mut Vec<ReactionRegister>,
    sender: &PeerKey,
    content: &ChatContent,
) -> bool {
    let Kind::React { key, on, .. } = &content.kind else {
        return false;
    };
    if let Some(register) = registers
        .iter_mut()
        .find(|register| register.sender == *sender && register.key == *key)
    {
        if (content.at, &content.nonce) <= (register.at, &register.nonce) {
            return false;
        }
        register.on = *on;
        register.at = content.at;
        register.nonce.clone_from(&content.nonce);
    } else {
        if registers
            .iter()
            .filter(|item| item.sender == *sender)
            .count()
            >= CHAT_REGISTERS_PER_SENDER
        {
            return false;
        }
        registers.push(ReactionRegister {
            sender: sender.clone(),
            key: key.clone(),
            on: *on,
            at: content.at,
            nonce: content.nonce.clone(),
        });
    }
    true
}

pub(super) fn text(
    conversation: &str,
    id: &str,
    sender: PeerKey,
    content: &ChatContent,
    now: UnixMillis,
) -> Option<StoredChatMessage> {
    let Kind::Text { text, reply } = &content.kind else {
        return None;
    };
    let at = if content.at > now.get().saturating_add(CHAT_CLOCK_SKEW_MS) {
        now.get()
    } else {
        content.at
    };
    let mut message = StoredChatMessage::new(id, conversation, sender, at, text);
    message.ext.clone_from(&content.ext);
    message.reply = reply.as_ref().map(|reply| ChatReply {
        to: reply.to.clone(),
        quote: None,
        state: None,
    });
    Some(message)
}

pub(super) fn edit(
    message: &mut StoredChatMessage,
    state: &mut Option<EditState>,
    sender: &PeerKey,
    content: &ChatContent,
) -> Result<bool, crate::peer::core::PeerError> {
    let Kind::Edit { of, rev, text } = &content.kind else {
        return Ok(false);
    };
    if message.author != *sender
        || message.deleted.is_some()
        || id(sender, of)? != message.id
        || !(1..=CHAT_EDIT_MAX).contains(rev)
    {
        return Ok(false);
    }
    if state.as_ref().is_some_and(|current| {
        (*rev, content.at, &content.nonce) <= (current.rev, current.at, &current.nonce)
    }) {
        return Ok(false);
    }
    message.text.clone_from(text);
    message.edited = Some(ChatEdited {
        at: content.at,
        count: u32::from(*rev),
    });
    *state = Some(EditState {
        rev: *rev,
        at: content.at,
        nonce: content.nonce.clone(),
    });
    Ok(true)
}

pub(super) fn delete(
    message: &mut StoredChatMessage,
    sender: &PeerKey,
    content: &ChatContent,
    at: i64,
    scope: ChatDeleteScope,
) -> Result<bool, crate::peer::core::PeerError> {
    let Kind::Delete { of } = &content.kind else {
        return Ok(false);
    };
    if message.author != *sender || id(sender, of)? != message.id {
        return Ok(false);
    }
    if let Some(deleted) = &mut message.deleted {
        if deleted.scope != ChatDeleteScope::Me || scope != ChatDeleteScope::Everyone {
            return Ok(false);
        }
        deleted.scope = scope;
        deleted.at = at;
        clear_deleted_content(message);
        return Ok(true);
    }
    message.deleted = Some(ChatDeletion { at, scope });
    clear_deleted_content(message);
    Ok(true)
}

pub(super) fn hide(message: &mut StoredChatMessage, at: i64) -> bool {
    if message.deleted.is_some() {
        return false;
    }
    message.deleted = Some(ChatDeletion {
        at,
        scope: ChatDeleteScope::Me,
    });
    clear_deleted_content(message);
    true
}

fn clear_deleted_content(message: &mut StoredChatMessage) {
    message.text.clear();
    message.reply = None;
    message.reactions.clear();
    message.ext = None;
    message.edited = None;
    message.status = None;
}
