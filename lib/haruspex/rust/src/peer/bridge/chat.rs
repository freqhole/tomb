//! the `chat_*` bridge methods: `peer.chat` over json. `chat_open` and `chat_send` answer
//! `unavailable` until a seal port is configured. remove with the `chat` lines in `bridge.rs`.

use serde::Deserialize;
use serde_json::Value;

use crate::{
    peer::{ChatCursor, ChatError, ChatSendInput, PeerCore},
    social::OrderedPage,
};

use super::{json_value, params, person, wire::chat::BridgeChatThread, BridgeError};

fn chat_error(error: ChatError) -> BridgeError {
    match error.limit {
        Some(limited) => BridgeError::limit_reached(limited),
        None => BridgeError::new(error.code.as_str(), error.detail),
    }
}

pub(super) async fn threads(core: &PeerCore) -> Result<Value, BridgeError> {
    let threads = core.chat().threads().await.map_err(chat_error)?;
    json_value(
        threads
            .into_iter()
            .map(BridgeChatThread::from)
            .collect::<Vec<_>>(),
    )
}

pub(super) async fn messages(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    struct Params {
        thread: String,
        before: Option<ChatCursor>,
        after: Option<ChatCursor>,
        limit: usize,
    }
    let Params {
        thread,
        before,
        after,
        limit,
    } = params(value)?;
    let page = match after {
        Some(cursor) => OrderedPage::After { cursor, limit },
        None => OrderedPage::Before {
            cursor: before,
            limit,
        },
    };
    let page = core.chat().messages(&thread, page).await;
    json_value(page.map_err(chat_error)?)
}

pub(super) async fn mark_read(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Params {
        thread: String,
        up_to: ChatCursor,
    }
    let Params { thread, up_to } = params(value)?;
    let marked = core.chat().mark_read(&thread, &up_to).await;
    marked.map(|()| Value::Null).map_err(chat_error)
}

pub(super) async fn mute(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    struct Params {
        thread: String,
        on: bool,
    }
    let Params { thread, on } = params(value)?;
    core.chat()
        .mute(&thread, on)
        .await
        .map(|()| Value::Null)
        .map_err(chat_error)
}

pub(super) async fn open(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    struct Params {
        friend: String,
    }
    let Params { friend } = params(value)?;
    let friend = person(&friend)?;
    json_value(core.chat().open(&friend).await.map_err(chat_error)?)
}

pub(super) async fn send(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Params {
        thread: String,
        text: String,
        reply_to: Option<String>,
    }

    let Params {
        thread,
        text,
        reply_to,
    } = params(value)?;
    let mut input = ChatSendInput::new(&text);
    if let Some(reply_to) = &reply_to {
        input = input.with_reply_to(reply_to);
    }
    json_value(core.chat().send(&thread, input).await.map_err(chat_error)?)
}

pub(super) async fn react(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    struct Params {
        thread: String,
        message: String,
        key: String,
        on: bool,
    }
    let Params {
        thread,
        message,
        key,
        on,
    } = params(value)?;
    core.chat()
        .react(&thread, &message, &key, on)
        .await
        .map(|()| Value::Null)
        .map_err(chat_error)
}

pub(super) async fn edit(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    struct Params {
        thread: String,
        message: String,
        text: String,
    }
    let Params {
        thread,
        message,
        text,
    } = params(value)?;
    core.chat()
        .edit(&thread, &message, &text)
        .await
        .map(|()| Value::Null)
        .map_err(chat_error)
}

pub(super) async fn remove(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    struct Params {
        thread: String,
        message: String,
    }
    let Params { thread, message } = params(value)?;
    core.chat()
        .remove(&thread, &message)
        .await
        .map(|()| Value::Null)
        .map_err(chat_error)
}

pub(super) async fn hide(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    struct Params {
        thread: String,
        message: String,
    }
    let Params { thread, message } = params(value)?;
    core.chat()
        .hide(&thread, &message)
        .await
        .map(|()| Value::Null)
        .map_err(chat_error)
}
