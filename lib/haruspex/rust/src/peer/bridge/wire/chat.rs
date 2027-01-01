//! bridge response types for chat and direct app data. `chat_threads` answers
//! `BridgeChatThread` rows, `chat_messages` a `ChatPage`, `chat_open` and `chat_send` a plain string, `app_send` an
//! `AppSend`; `AppData` is the `app.data` event item. `OrderedCursor` is registered here once for
//! every bridge page cursor.

use serde::{Deserialize, Serialize};
use zod_gen::ZodGenerator;
use zod_gen_derive::ZodSchema;

use crate::{
    identity::PeerKey,
    peer::{
        AppData, AppSend, ChatDeleteScope, ChatDeletion, ChatEdited, ChatMessageStatus, ChatPage,
        ChatReaction, ChatReply, ChatReplyState, StoredChatMessage, ThreadSummary,
    },
    social::OrderedCursor,
};

/// one `chat_threads` row: `ThreadSummary` with `unread` as `u64`, since `usize` has no zod schema.
#[derive(Serialize, ZodSchema)]
pub(crate) struct BridgeChatThread {
    id: String,
    members: Vec<PeerKey>,
    #[serde(rename = "createdAt")]
    created_at: i64,
    #[serde(rename = "lastMessage", skip_serializing_if = "Option::is_none")]
    last_message: Option<StoredChatMessage>,
    #[serde(rename = "lastActivityAt")]
    last_activity_at: i64,
    #[serde(rename = "readUpTo", skip_serializing_if = "Option::is_none")]
    read_up_to: Option<OrderedCursor>,
    unread: u64,
    muted: bool,
}

impl From<ThreadSummary> for BridgeChatThread {
    fn from(thread: ThreadSummary) -> Self {
        Self {
            id: thread.id,
            members: thread.members,
            created_at: thread.created_at,
            last_message: thread.last_message,
            last_activity_at: thread.last_activity_at,
            read_up_to: thread.read_up_to,
            unread: thread.unread as u64,
            muted: thread.muted,
        }
    }
}

#[derive(Deserialize, ZodSchema)]
pub(crate) struct BridgeChatEditInput {
    pub(crate) thread: String,
    pub(crate) message: String,
    pub(crate) text: String,
}

#[derive(Deserialize, ZodSchema)]
pub(crate) struct BridgeChatMessageInput {
    pub(crate) thread: String,
    pub(crate) message: String,
}

#[derive(Deserialize, ZodSchema)]
pub(crate) struct BridgeChatMarkReadInput {
    pub(crate) thread: String,
    #[serde(rename = "upTo")]
    pub(crate) up_to: OrderedCursor,
}

#[derive(Deserialize, ZodSchema)]
pub(crate) struct BridgeChatThreadInput {
    pub(crate) thread: String,
}

pub(crate) fn register_types(generator: &mut ZodGenerator) {
    generator.add_schema::<AppSend>("AppSend");
    generator.add_schema::<AppData>("AppData");
    generator.add_schema::<OrderedCursor>("OrderedCursor");
    generator.add_schema::<ChatMessageStatus>("ChatMessageStatus");
    generator.add_schema::<ChatDeleteScope>("ChatDeleteScope");
    generator.add_schema::<ChatDeletion>("ChatDeletion");
    generator.add_schema::<ChatEdited>("ChatEdited");
    generator.add_schema::<ChatReplyState>("ChatReplyState");
    generator.add_schema::<ChatReply>("ChatReply");
    generator.add_schema::<ChatReaction>("ChatReaction");
    generator.add_schema::<StoredChatMessage>("StoredChatMessage");
    generator.add_schema::<BridgeChatThread>("BridgeChatThread");
    generator.add_schema::<ChatPage>("ChatPage");
    generator.add_schema::<BridgeChatEditInput>("BridgeChatEditInput");
    generator.add_schema::<BridgeChatMarkReadInput>("BridgeChatMarkReadInput");
    generator.add_schema::<BridgeChatMessageInput>("BridgeChatMessageInput");
    generator.add_schema::<BridgeChatThreadInput>("BridgeChatThreadInput");
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::identity::PeerKey;

    #[test]
    fn app_send_and_chat_status_keep_their_bridge_values() {
        let sends = [AppSend::Delivered, AppSend::Unreachable, AppSend::Refused];
        assert_eq!(
            serde_json::to_value(sends).unwrap(),
            json!(["delivered", "unreachable", "refused"])
        );
        let statuses = [
            ChatMessageStatus::Pending,
            ChatMessageStatus::Sent,
            ChatMessageStatus::Delivered,
            ChatMessageStatus::Read,
            ChatMessageStatus::Failed,
            ChatMessageStatus::Discarded,
        ];
        let names = [
            "pending",
            "sent",
            "delivered",
            "read",
            "failed",
            "discarded",
        ];
        assert_eq!(serde_json::to_value(statuses).unwrap(), json!(names));
        for status in names {
            let parsed: ChatMessageStatus = serde_json::from_value(json!(status)).unwrap();
            assert_eq!(serde_json::to_value(parsed).unwrap(), json!(status));
        }
    }

    #[test]
    fn chat_threads_and_pages_keep_their_bridge_shape() {
        let author = PeerKey::parse(&"ab".repeat(32)).unwrap();
        let key = serde_json::to_value(&author).unwrap();
        let full = json!({
            "id": "m1", "threadId": "t1", "author": key, "sentAt": 5, "text": "hi",
            "contentType": "haruspex:chat",
            "reply": { "to": "m0", "quote": "q", "state": "held" },
            "reactions": [{ "key": "+1", "by": [key] }],
            "ext": { "app": 1 }, "status": "sent",
        });
        let message: StoredChatMessage = serde_json::from_value(full.clone()).unwrap();
        assert_eq!(serde_json::to_value(&message).unwrap(), full);
        let bare = StoredChatMessage::new("m2", "t1", author.clone(), 6, "yo");
        assert_eq!(
            serde_json::to_value(&bare).unwrap(),
            json!({
                "id": "m2", "threadId": "t1", "author": key, "sentAt": 6, "text": "yo",
                "contentType": "haruspex:chat",
            })
        );

        let cursor = OrderedCursor {
            at: 5,
            id: "m1".into(),
        };
        let mut thread = ThreadSummary {
            id: "t1".into(),
            members: vec![author],
            created_at: 1,
            last_message: None,
            last_activity_at: 1,
            read_up_to: None,
            unread: 0,
            muted: false,
        };
        let bridged = |thread: &ThreadSummary| {
            let value = serde_json::to_value(BridgeChatThread::from(thread.clone())).unwrap();
            assert_eq!(value, serde_json::to_value(thread).unwrap());
            value
        };
        assert_eq!(
            bridged(&thread),
            json!({
                "id": "t1", "members": [key], "createdAt": 1, "lastActivityAt": 1, "unread": 0,
                "muted": false,
            })
        );
        thread.last_message = Some(bare.clone());
        thread.read_up_to = Some(cursor.clone());
        thread.unread = 2;
        let value = bridged(&thread);
        assert_eq!(value["lastMessage"]["id"], json!("m2"));
        assert_eq!(value["readUpTo"], json!({ "at": 5, "id": "m1" }));

        let mut page = ChatPage {
            items: vec![bare],
            next: None,
        };
        assert_eq!(
            serde_json::to_value(&page)
                .unwrap()
                .as_object()
                .unwrap()
                .len(),
            1
        );
        page.next = Some(cursor);
        assert_eq!(
            serde_json::to_value(&page).unwrap()["next"],
            json!({ "at": 5, "id": "m1" })
        );
    }
}
