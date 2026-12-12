//! forwards local or remote library revisions through the existing Tauri channel pattern.

use futures_util::{stream, StreamExt};
use grimoire::{
    federation::transport::{subscribe_library_availability_remote, EventsServerMsg},
    jobs::job_events::CloseReason,
};
use serde::Serialize;
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        LazyLock, Mutex,
    },
};
use tauri::ipc::Channel;
use tokio::task::JoinHandle;

#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AvailabilityFrame {
    Revision { revision: String },
    Closed { reason: CloseReason },
}

static SESSIONS: LazyLock<Mutex<HashMap<String, JoinHandle<()>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

#[tauri::command]
pub async fn library_availability_subscribe(
    app_handle: tauri::AppHandle,
    events: Channel<AvailabilityFrame>,
    target_peer: Option<String>,
) -> Result<String, String> {
    let live = if let Some(peer) = target_peer {
        let remote = subscribe_library_availability_remote(&peer)
            .await
            .map_err(|error| error.to_string())?;
        stream::unfold(remote, |mut remote| async move {
            let revision = match remote.next_frame().await {
                Some(EventsServerMsg::LibraryAvailability { revision, .. }) => Ok(revision),
                Some(EventsServerMsg::Close { reason, .. }) => Err(reason),
                Some(_) => Err(CloseReason::Internal(
                    "unexpected availability frame".into(),
                )),
                None => Err(CloseReason::Internal("availability stream ended".into())),
            };
            Some((revision, remote))
        })
        .boxed()
    } else {
        crate::commands::get_caller_from_app_config(&app_handle)?;
        grimoire::external_storage::availability_events::subscribe()
            .await
            .map_err(|error| error.to_string())?
    };
    let session_id = format!(
        "library-availability-{}",
        NEXT_ID.fetch_add(1, Ordering::Relaxed)
    );
    let task_id = session_id.clone();
    let mut sessions = SESSIONS.lock().unwrap();
    let handle = tokio::spawn(async move {
        let mut live = live;
        while let Some(item) = live.next().await {
            let frame = match item {
                Ok(revision) => AvailabilityFrame::Revision { revision },
                Err(reason) => {
                    let _ = events.send(AvailabilityFrame::Closed { reason });
                    break;
                }
            };
            if events.send(frame).is_err() {
                break;
            }
        }
        SESSIONS.lock().unwrap().remove(&task_id);
    });
    sessions.insert(session_id.clone(), handle);
    Ok(session_id)
}

#[tauri::command]
pub fn library_availability_unsubscribe(session_id: String) {
    if let Some(handle) = SESSIONS.lock().unwrap().remove(&session_id) {
        handle.abort();
    }
}
