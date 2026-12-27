//! pure text projection; the ordered store owns the first-write-wins check.

use crate::{identity::PeerKey, social::UnixMillis};

use super::{
    content::{ChatContent, Kind},
    StoredChatMessage,
};

const CHAT_CLOCK_SKEW_MS: i64 = 120_000;

pub(super) fn text(
    conversation: &str,
    id: &str,
    sender: PeerKey,
    content: &ChatContent,
    now: UnixMillis,
) -> Option<StoredChatMessage> {
    let Kind::Text { text, .. } = &content.kind else {
        return None;
    };
    let at = if content.at > now.get().saturating_add(CHAT_CLOCK_SKEW_MS) {
        now.get()
    } else {
        content.at
    };
    let mut message = StoredChatMessage::new(id, conversation, sender, at, text);
    message.ext.clone_from(&content.ext);
    Some(message)
}
