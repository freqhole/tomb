//! invoke commands and event payloads exposed by the tauri shell.

use haruspex::{
    friend::FriendStore,
    inbox::{InboxItem, InboxQuery, InboxState, InboxStore},
    protocol::service::FriendzEvent,
};
use serde::Serialize;
use tauri::State;

use crate::runtime::AppState;

const MAX_FILE_BYTES: usize = 25 * 1024 * 1024;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HelloIdentity {
    name: String,
    peer_key: String,
    node_id: String,
    hub_url: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FriendView {
    peer: String,
    name: Option<String>,
    status: String,
    online: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InboxView {
    id: String,
    kind: String,
    peer: String,
    title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    file_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    size: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileReceipt {
    hash: String,
    size: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HelloEvent {
    pub(crate) kind: String,
    pub(crate) peer: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) online: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) file_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) mime_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) size: Option<u64>,
}

pub(crate) fn event_to_hello(event: FriendzEvent) -> Option<HelloEvent> {
    match event {
        FriendzEvent::PeerOnline { node_id, .. } => Some(HelloEvent {
            kind: "presence".into(),
            peer: node_id,
            online: Some(true),
            text: None,
            file_name: None,
            mime_type: None,
            hash: None,
            size: None,
        }),
        FriendzEvent::PeerOffline { node_id } => Some(HelloEvent {
            kind: "presence".into(),
            peer: node_id,
            online: Some(false),
            text: None,
            file_name: None,
            mime_type: None,
            hash: None,
            size: None,
        }),
        _ => None,
    }
}

#[tauri::command]
pub(crate) fn whoami(state: State<'_, AppState>) -> HelloIdentity {
    HelloIdentity {
        name: state.name.clone(),
        peer_key: state.peer_key.clone(),
        node_id: state.node_id.clone(),
        hub_url: None,
    }
}

#[tauri::command]
pub(crate) async fn list_friends(state: State<'_, AppState>) -> Result<Vec<FriendView>, String> {
    let edges = state
        .friend_store
        .list_edges(None)
        .await
        .map_err(|error| format!("could not list friends: {error}"))?;
    let mut friends = Vec::new();
    for edge in edges.into_iter().filter(|edge| !edge.is_deleted()) {
        let Some(node_id) = edge
            .iroh_node_id
            .as_ref()
            .map(|node_id| node_id.node_id.clone())
        else {
            continue;
        };
        friends.push(FriendView {
            online: state.service.is_online(&node_id).await,
            peer: node_id,
            name: edge.alias,
            status: edge.status.as_str().to_owned(),
        });
    }
    Ok(friends)
}

#[tauri::command]
pub(crate) async fn list_inbox(state: State<'_, AppState>) -> Result<Vec<InboxView>, String> {
    let items = state
        .inbox_store
        .list(&InboxQuery {
            app: Some("hello-tauri".into()),
            states: Some(vec![InboxState::New, InboxState::Seen]),
            limit: 100,
        })
        .await
        .map_err(|error| format!("could not list inbox: {error:?}"))?;
    items.into_iter().map(inbox_view).collect()
}

fn inbox_view(item: InboxItem) -> Result<InboxView, String> {
    Ok(InboxView {
        id: item.envelope.id,
        kind: item.body.kind,
        peer: item
            .body
            .from
            .canonical_text()
            .map_err(|error| format!("stored inbox item has an invalid sender key: {error}"))?,
        title: item.body.summary.title,
        text: item.body.summary.message,
        file_name: None,
        hash: None,
        size: None,
    })
}

#[tauri::command]
pub(crate) fn friend_link() -> Result<String, String> {
    Err("friend-link codec is not available in the public haruspex API".into())
}

#[tauri::command]
pub(crate) fn add_friend(_link: String) -> Result<(), String> {
    Err("friend-link codec is not available in the public haruspex API".into())
}

#[tauri::command]
pub(crate) fn send_message(
    _state: State<'_, AppState>,
    _peer: String,
    _text: String,
) -> Result<(), String> {
    Err("chat is disabled: no authorized inbox delivery path is available".into())
}

#[tauri::command]
pub(crate) fn send_file(
    _peer: String,
    _file_name: String,
    _mime_type: Option<String>,
    data: Vec<u8>,
) -> Result<FileReceipt, String> {
    if data.len() > MAX_FILE_BYTES {
        return Err("file exceeds the 25 MiB limit".into());
    }
    Err("verified blob delivery is not available in the public haruspex API".into())
}
