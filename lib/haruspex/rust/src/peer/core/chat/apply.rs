//! pure chat projection; the ordered store owns the text first-write-wins check.

use serde::{Deserialize, Serialize};

use crate::{identity::PeerKey, social::UnixMillis};

use super::{
    content::{ChatContent, Kind, CHAT_REGISTERS_PER_SENDER},
    ChatReply, StoredChatMessage,
};

const CHAT_CLOCK_SKEW_MS: i64 = 120_000;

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
