//! dispatch - the transport-agnostic core, and its per-message handlers.

use std::sync::atomic::Ordering;

use tokio::time::Instant;

use crate::acl::caller::Caller;
use crate::protocol::features::negotiate;
use crate::protocol::messages::{
    CoreMessage, FriendzMessage, UnsupportedMessage, HEARTBEAT_TIMEOUT_MS,
};

use super::{FriendzEvent, FriendzResponse, FriendzService};

/// given a caller identity and a parsed message, update presence state as
/// needed and return what (if anything) to send back. zero iroh types in
/// this signature - a transport shell (the `iroh` feature's
/// `FriendzProtocolHandler::accept`, or any future http/websocket binding)
/// does nothing but: extract the caller's identity, read a framed message
/// via `crate::protocol::codec`, call this function, write the response
/// back via the codec.
pub async fn dispatch(
    service: &FriendzService,
    caller: &Caller,
    msg: FriendzMessage,
) -> FriendzResponse {
    if let FriendzMessage::Unsupported(unsupported) = &msg {
        return handle_unsupported(service, caller, unsupported, unsupported.is_request()).await;
    }
    match &msg {
        FriendzMessage::Core(CoreMessage::Hello { capabilities, .. })
        | FriendzMessage::Core(CoreMessage::HelloOk { capabilities, .. }) => {
            let local = service.local_capabilities.read().await;
            let agreed = negotiate(
                local.as_ref().map(|caps| &caps.features),
                Some(&capabilities.features),
            );
            service
                .peer_features
                .lock()
                .await
                .insert(caller.node_id.clone(), agreed);
            let mut agents = service.peer_agents.lock().await;
            match &capabilities.agent {
                Some(agent) => agents.insert(caller.node_id.clone(), agent.clone()),
                None => agents.remove(&caller.node_id),
            };
        }
        _ => {}
    }
    let response = match &msg {
        FriendzMessage::Core(CoreMessage::ProfileRequest { .. }) => {
            handle_profile_request(service).await
        }

        FriendzMessage::Core(CoreMessage::Hello { .. }) => handle_hello(service, caller).await,
        FriendzMessage::Core(CoreMessage::Heartbeat { .. }) => {
            handle_heartbeat(service, caller).await
        }
        FriendzMessage::Core(CoreMessage::OfflineAnnouncement { .. }) => {
            handle_offline_announcement(service, caller).await
        }
        // every other message is real business logic (friend accept/reject
        // decisions, knock accept/deny, acl changes, gossip merges, blob
        // fetches, identity updates, protocol errors, app extensions) that
        // depends on stores this service does not hold - see the module
        // doc comment. `MessageReceived` (emitted unconditionally below)
        // is how app-level code learns about them.
        _ => FriendzResponse::None,
    };

    let _ = service.events.send(FriendzEvent::MessageReceived {
        from_node_id: caller.node_id.clone(),
        message: Box::new(msg),
    });

    response
}

pub(super) async fn handle_unsupported(
    service: &FriendzService,
    caller: &Caller,
    unsupported: &UnsupportedMessage,
    is_request: bool,
) -> FriendzResponse {
    service.unsupported_total.fetch_add(1, Ordering::Relaxed);
    {
        let mut seen = service.unsupported_seen.lock().await;
        let key = (caller.node_id.clone(), unsupported.message_type.clone());
        if seen.len() < 1024 && seen.insert(key) {
            tracing::warn!(
                peer = %caller.node_id,
                message_type = %unsupported.message_type,
                reason = unsupported.reason.as_str(),
                "unsupported friendz message"
            );
        }
    }
    let _ = service.events.send(FriendzEvent::Unsupported {
        from_node_id: caller.node_id.clone(),
        message_type: unsupported.message_type.clone(),
        reason: unsupported.reason.clone(),
    });
    if is_request {
        FriendzResponse::Message(FriendzMessage::Core(CoreMessage::Error {
            v: 1,
            code: "unsupported".to_string(),
            message: unsupported.reply_text(),
        }))
    } else {
        FriendzResponse::None
    }
}

async fn handle_profile_request(service: &FriendzService) -> FriendzResponse {
    let profile = service.local_profile.read().await;
    match profile.as_ref() {
        Some(p) => FriendzResponse::Message(FriendzMessage::Core(CoreMessage::ProfileResponse {
            v: 1,
            username: p.username.clone(),
            bio: p.bio.clone(),
            avatar_data_url: p.avatar_data_url.clone(),
            accent_color: p.accent_color,
            profile_doc_id: p.profile_doc_id.clone(),
            profile_updated_at: p.profile_updated_at.clone(),
            is_hub: p.is_hub,
            ext: None,
            status: None,
        })),
        None => FriendzResponse::None,
    }
}

async fn handle_hello(service: &FriendzService, caller: &Caller) -> FriendzResponse {
    mark_online_if_new(service, &caller.node_id, "").await;

    let capabilities = service.local_capabilities.read().await;
    match capabilities.as_ref() {
        Some(capabilities) => {
            FriendzResponse::Message(FriendzMessage::Core(CoreMessage::HelloOk {
                v: 1,
                node_id: service.local_node_id.clone(),
                username: Some(service.local_username.read().await.clone()),
                avatar_blob_id: None,
                capabilities: capabilities.clone(),
            }))
        }
        None => FriendzResponse::None,
    }
}

async fn handle_heartbeat(service: &FriendzService, caller: &Caller) -> FriendzResponse {
    let was_online = mark_online_if_new(service, &caller.node_id, "").await;
    if was_online {
        return FriendzResponse::None;
    }
    FriendzResponse::Message(service.build_heartbeat().await)
}

async fn handle_offline_announcement(service: &FriendzService, caller: &Caller) -> FriendzResponse {
    let mut state = service.presence.lock().await;
    service.peer_features.lock().await.remove(&caller.node_id);
    service.peer_agents.lock().await.remove(&caller.node_id);
    if state.last_seen.remove(&caller.node_id).is_some() {
        drop(state);
        let _ = service.events.send(FriendzEvent::PeerOffline {
            node_id: caller.node_id.clone(),
        });
    }
    FriendzResponse::None
}

/// record a heartbeat/hello from `node_id`. returns `true` if the peer was
/// already online (so callers can skip the "just came online" side
/// effects), `false` (and emits `PeerOnline`) on a first-seen transition.
async fn mark_online_if_new(service: &FriendzService, node_id: &str, username: &str) -> bool {
    let was_online;
    {
        let mut state = service.presence.lock().await;
        let now = Instant::now();
        was_online = state
            .last_seen
            .get(node_id)
            .map(|t| now.duration_since(*t).as_millis() < HEARTBEAT_TIMEOUT_MS as u128)
            .unwrap_or(false);
        state.last_seen.insert(node_id.to_string(), now);
    }
    if !was_online {
        let _ = service.events.send(FriendzEvent::PeerOnline {
            node_id: node_id.to_string(),
            username: username.to_string(),
        });
    }
    was_online
}
