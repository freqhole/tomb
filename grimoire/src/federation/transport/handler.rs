//! incoming P2P request handler
//!
//! handles incoming P2P requests by dispatching to offal
//!
//! used by:
//! - tauri app for local P2P serving
//! - CLI for standalone P2P serving mode
//!
//! peer trust:
//! 1. is_known_peer - check if node_id is in user_peer_nodez (fast local DB check)
//! 2. resolve_peer - if haruspex configured, lookup via haruspex (may auto-create user)
//! 3. remotez::is_known_remote_peer - a peer we ourselves added as a remote
//! 4. pending_remotez::is_pending_remote_peer - a peer we sent a knock to
//!    or issued a device-link invite for, awaiting its response
//!
//! connections are always accepted regardless of peer trust - trust is
//! enforced per-route in `handle_stream` instead:
//! - ordinary `RouteAuth::Public` routes (derived from the offal route
//!   registry, see `is_public_endpoint`) dispatch unconditionally, same as
//!   a plain public http endpoint would (discovery, radio info, ...).
//! - the `/api/internal/*` callback routes (device-linked, knock-accepted)
//!   are public in the sense that they don't need a registered user
//!   account, but still require `trusted` - specifically, a peer we
//!   proactively marked as expected via #4 above the moment we sent the
//!   knock/invite. this is the fix for a real chicken-and-egg bug: the
//!   peer notifying us of this is, from our perspective, unrecognized by
//!   any of #1-3 at the moment it calls back (we only become "known" to
//!   it as a *result* of this exact callback) - but it's never a stranger
//!   either, since we dialed it first and know exactly which node_id to
//!   expect a response from. requiring `trusted` here (rather than making
//!   these routes unconditionally public) is what actually closes that
//!   gap without reopening it to a peer we never contacted spoofing one of
//!   these callbacks.
//! - `/api/knock` (creating a *new* knock) additionally accepts an
//!   untrusted peer when `knocking_enabled` is on - this is the one place
//!   a genuine stranger is meant to be let in.
//! - everything else needs `get_caller_for_peer` to resolve the peer to a
//!   real user account.

use crate::api_registry::Method as OffalMethod;
use crate::blobz;
use crate::config::get_config;
use crate::federation::resolver::{is_knocking_enabled, is_known_peer, resolve_peer};
use crate::federation::transport::protocol::PeerMessage;
use crate::media_blobz::get_media_blob_with_data;
use crate::offal::dispatch as offal_dispatch;
use crate::offal::Caller;
use crate::pending_remotez::is_pending_remote_peer;
use crate::users::{UserRole, UserService};

use iroh::PublicKey;
use serde_json::{json, Value as JsonValue};
use tokio::fs::File;

/// convert string method to offal Method
fn to_offal_method(method: &str) -> Option<OffalMethod> {
    match method.to_uppercase().as_str() {
        "GET" => Some(OffalMethod::GET),
        "POST" => Some(OffalMethod::POST),
        "PATCH" => Some(OffalMethod::PATCH),
        "HEAD" => Some(OffalMethod::HEAD),
        _ => None,
    }
}
use tokio::io::AsyncReadExt;
use tracing::{debug, info, warn};

/// handle an incoming connection from a peer
///
/// this is the main entry point for P2P request handling.
/// accepts streams and processes requests via offal::dispatch().
///
/// every connection is accepted regardless of peer trust - see this
/// module's doc comment for exactly how trust is enforced per-route
/// instead, in `handle_stream`.
pub async fn handle_incoming(peer_node_id: PublicKey, conn: iroh::endpoint::Connection) {
    let node_id_str = peer_node_id.to_string();
    let node_id_short = &node_id_str[..16];

    let known = is_known_peer(&node_id_str).await;
    let resolved = !known && resolve_peer(&node_id_str).await.user.is_some();
    let remote_peer =
        !known && !resolved && crate::remotez::is_known_remote_peer(&node_id_str).await;
    let pending_peer =
        !known && !resolved && !remote_peer && is_pending_remote_peer(&node_id_str).await;
    let trusted = known || resolved || remote_peer || pending_peer;

    if known {
        debug!(
            "[p2p-handler] connection from known peer: {}",
            node_id_short
        );
    } else if resolved {
        debug!(
            "[p2p-handler] connection from haruspex-resolved peer: {}",
            node_id_short
        );
    } else if remote_peer {
        debug!(
            "[p2p-handler] connection from a peer in our own remotez list: {}",
            node_id_short
        );
    } else if pending_peer {
        debug!(
            "[p2p-handler] connection from a pending remote peer (awaiting knock/device-link response): {}",
            node_id_short
        );
    } else {
        debug!(
            "[p2p-handler] connection from unrecognized peer: {} (public routes only)",
            node_id_short
        );
    }

    // accept streams in a loop
    loop {
        debug!("[p2p-handler] waiting for stream from {}", node_id_short);
        match conn.accept_bi().await {
            Ok((send, recv)) => {
                debug!("[p2p-handler] accepted stream from {}", node_id_short);
                let node_id_str = node_id_str.clone();
                let node_id_short = node_id_short.to_string();

                // handle each stream concurrently
                tokio::spawn(async move {
                    if let Err(e) =
                        handle_stream(send, recv, &node_id_str, &node_id_short, trusted).await
                    {
                        warn!("[p2p-handler] stream error from {}: {}", node_id_short, e);
                    }
                });
            }
            Err(e) => {
                debug!(
                    "[p2p-handler] connection closed from {}: {}",
                    node_id_short, e
                );
                break;
            }
        }
    }
}

/// handle a single bidirectional stream
async fn handle_stream(
    mut send: iroh::endpoint::SendStream,
    mut recv: iroh::endpoint::RecvStream,
    node_id_str: &str,
    node_id_short: &str,
    trusted: bool,
) -> Result<(), String> {
    // read the request message
    let federation_config = get_config().federation.clone();
    let max_size = federation_config
        .as_ref()
        .map(|f| f.max_message_size_bytes())
        .unwrap_or(10 * 1024 * 1024);
    // read the full message as JSON
    let msg_bytes = match recv.read_to_end(max_size).await {
        Ok(bytes) => bytes,
        Err(e) => {
            // distinguish "message exceeds the configured size cap" (a
            // specific, actionable condition - usually a client trying to
            // embed a large file directly instead of using a blob-pull
            // upload path) from a generic transport read failure.
            let (error, error_type) = if matches!(e, iroh::endpoint::ReadToEndError::TooLong) {
                (
                    format!(
                        "message exceeds this connection's {}mb size limit - large file \
                         transfers must use a blob-pull upload path instead of embedding \
                         data directly in the request",
                        max_size / (1024 * 1024)
                    ),
                    "message_too_large",
                )
            } else {
                (
                    format!("failed to read message: {}", e),
                    "stream_read_failed",
                )
            };
            let resp = PeerMessage::ErrorResponse {
                id: None,
                error: error.clone(),
                error_type: Some(error_type.to_string()),
            };
            // best-effort: the send side may itself be broken, in which case
            // this is a no-op and the caller still sees the original error.
            let _ = send_response(&mut send, &resp).await;
            return Err(error);
        }
    };

    let msg: PeerMessage = match serde_json::from_slice(&msg_bytes) {
        Ok(m) => m,
        Err(e) => {
            let error = format!("failed to parse message: {}", e);
            let resp = PeerMessage::ErrorResponse {
                id: None,
                error: error.clone(),
                error_type: Some("message_parse_failed".to_string()),
            };
            let _ = send_response(&mut send, &resp).await;
            return Err(error);
        }
    };

    match msg {
        PeerMessage::ApiRequest {
            id,
            method,
            path,
            body,
        } => {
            info!(
                "[p2p-handler] dispatch: {} {} from {}",
                method, path, node_id_short
            );

            // check if this is a public endpoint (no auth required)
            let is_public = is_public_endpoint(&method, &path);

            // two public routes still need a peer-trust gate, each for a
            // different reason - everything else public (discovery, radio
            // info, ...) is meant to be reachable by any peer, no
            // relationship required, same as a plain public http endpoint.
            let is_internal_callback =
                path == "/api/internal/knock-accepted" || path == "/api/internal/device-linked";
            if is_internal_callback && !trusted {
                // these callbacks only ever come from a peer we dialed
                // first (we sent the knock / issued the device-link
                // invite) - an untrusted peer here isn't a legitimate late
                // response, it's an unsolicited peer trying to spoof one.
                debug!(
                    "[p2p-handler] rejecting {} from untrusted peer: {}",
                    path, node_id_short
                );
                let resp = PeerMessage::ApiResponse {
                    id,
                    status: 403,
                    body:
                        r#"{"success":false,"message":"not expecting a callback from this peer"}"#
                            .to_string(),
                };
                send_response(&mut send, &resp).await?;
                return Ok(());
            }
            if path == "/api/knock" && !trusted && !is_knocking_enabled() {
                // creating a *new* knock, on the other hand, is the one
                // place a genuine stranger is meant to be let in - gated
                // on the operator's own `knocking_enabled` toggle instead.
                debug!(
                    "[p2p-handler] rejecting knock from untrusted peer (knocking disabled): {}",
                    node_id_short
                );
                let resp = PeerMessage::ApiResponse {
                    id,
                    status: 403,
                    body: r#"{"success":false,"message":"knocking is disabled on this server"}"#
                        .to_string(),
                };
                send_response(&mut send, &resp).await?;
                return Ok(());
            }

            // get caller for this peer
            let caller = if is_public {
                // public endpoints get a viewer caller (lowest privilege)
                Caller::new("guest", "guest", UserRole::Viewer)
            } else {
                match get_caller_for_peer(node_id_str).await {
                    Some(c) => c,
                    None => {
                        warn!(
                            "rejecting request from unknown peer: {} {} from {}",
                            method, path, node_id_short
                        );
                        let resp = PeerMessage::ApiResponse {
                            id,
                            status: 401,
                            body:
                                r#"{"success":false,"message":"unauthorized: peer not registered"}"#
                                    .to_string(),
                        };
                        send_response(&mut send, &resp).await?;
                        return Ok(());
                    }
                }
            };

            // parse request body
            let mut json_body: JsonValue = body
                .as_ref()
                .and_then(|b| serde_json::from_str(b).ok())
                .unwrap_or(JsonValue::Null);

            // inject node_id for routes that need to know who's connecting
            // (knock/invite for pending requests, upload for iroh-blobs pull,
            // webauthn for p2p passkey register/login flows, sync-by-blake3
            // for the best-effort job-notify completion push, the two
            // internal callbacks below so they report the transport-
            // verified identity instead of trusting whatever `peer_addr`
            // the request body itself claims)
            if path == "/api/knock"
                || path == "/api/knock/status"
                || path == "/api/auth/invite"
                || path == "/api/auth/webauthn/register/start"
                || path == "/api/auth/webauthn/register/finish"
                || path == "/api/auth/webauthn/login/start"
                || path == "/api/auth/webauthn/login/finish"
                || path == "/api/upload/music-by-blake3"
                || path == "/api/upload/video-by-blake3"
                || path == "/api/sync/song-by-blake3"
                || path == "/api/sync/video-by-blake3"
                || is_internal_callback
            {
                if let Some(obj) = json_body.as_object_mut() {
                    obj.insert(
                        "node_id".to_string(),
                        JsonValue::String(node_id_str.to_string()),
                    );
                } else if json_body.is_null() {
                    json_body = json!({ "node_id": node_id_str });
                }
            }

            // dispatch via offal
            let response =
                offal_dispatch(&path, &caller, json_body, to_offal_method(&method)).await;

            // convert GrimoireResponse to HTTP-like response
            let status = if response.success {
                200u16
            } else {
                // map error types to status codes
                let status = if response.errors.iter().any(|e| e.error_type == "forbidden") {
                    403
                } else if response
                    .errors
                    .iter()
                    .any(|e| e.error_type == "not_found" || e.error_type == "route_not_found")
                {
                    404
                } else if response
                    .errors
                    .iter()
                    .any(|e| e.error_type == "bad_request")
                {
                    400
                } else {
                    500
                };
                status
            };
            let json = crate::offal::response_json(&response, !is_public)
                .await
                .map_err(|error| format!("could not prepare API response: {error}"))?;
            let response_body = serde_json::to_string(&json)
                .map_err(|error| format!("could not serialize API response: {error}"))?;

            let resp = PeerMessage::ApiResponse {
                id,
                status,
                body: response_body,
            };
            send_response(&mut send, &resp).await?;
        }

        PeerMessage::HelloImageRequest { id } => {
            debug!("hello image request from {}", node_id_short);

            // public endpoint - use offal dispatch
            let caller = Caller::new("guest", "guest", UserRole::Viewer);
            let response = offal_dispatch(
                "/api/hello/image",
                &caller,
                JsonValue::Null,
                Some(OffalMethod::GET),
            )
            .await;

            if response.success {
                // the response should contain blob info - extract and stream
                if let Some(data) = response.data {
                    if let Some(blob_id) = data.get("blob_id").and_then(|v| v.as_str()) {
                        // stream the blob
                        if let Ok((blob, db_data)) = get_media_blob_with_data(blob_id).await {
                            let bytes = if let Some(data) = db_data {
                                Some(data)
                            } else if let Some(ref local_path) = blob.local_path {
                                read_file_to_bytes(local_path).await.ok()
                            } else {
                                None
                            };

                            if let Some(bytes) = bytes {
                                let resp = PeerMessage::HelloImageResponse {
                                    id,
                                    size: Some(bytes.len() as u64),
                                    content_type: blob.mime.clone(),
                                    error: None,
                                    error_type: None,
                                };
                                send_length_prefixed(&mut send, &resp).await?;
                                send.write_all(&bytes)
                                    .await
                                    .map_err(|e| format!("failed to write image data: {}", e))?;
                                send.finish()
                                    .map_err(|e| format!("failed to finish image stream: {}", e))?;
                                return Ok(());
                            }
                        }
                    }
                }

                // no image available
                let resp = PeerMessage::HelloImageResponse {
                    id,
                    size: None,
                    content_type: None,
                    error: Some("server image not configured".to_string()),
                    error_type: Some("hello_image_not_configured".to_string()),
                };
                send_length_prefixed(&mut send, &resp).await?;
            } else {
                let error_type = response.errors.first().map(|e| e.error_type.clone());
                let resp = PeerMessage::HelloImageResponse {
                    id,
                    size: None,
                    content_type: None,
                    error: Some(response.message),
                    error_type,
                };
                send_length_prefixed(&mut send, &resp).await?;
            }
        }

        PeerMessage::EnsureBlobRequest { id, blake3_hash } => {
            tracing::info!(
                "ensure_blob_request: received from peer {} for blake3 {}",
                node_id_short,
                &blake3_hash[..16.min(blake3_hash.len())],
            );

            // require auth
            let _caller = match get_caller_for_peer(node_id_str).await {
                Some(c) => c,
                None => {
                    tracing::warn!(
                        "ensure_blob_request: UNAUTHORIZED peer {} asked for blake3 {}",
                        node_id_short,
                        &blake3_hash[..16.min(blake3_hash.len())],
                    );
                    let resp = PeerMessage::EnsureBlobResponse {
                        id,
                        available: false,
                        error: Some("unauthorized: peer not registered".to_string()),
                        error_type: Some("unauthorized".to_string()),
                    };
                    send_response(&mut send, &resp).await?;
                    return Ok(());
                }
            };

            // ensure blob is loaded into FsStore
            use blobz::EnsureBlobOutcome;
            let resp = match blobz::ensure_blob_by_blake3(&blake3_hash).await {
                EnsureBlobOutcome::Available => {
                    tracing::info!(
                        "ensure_blob_request: result for peer {} blake3 {} -> available",
                        node_id_short,
                        &blake3_hash[..16.min(blake3_hash.len())],
                    );
                    PeerMessage::EnsureBlobResponse {
                        id,
                        available: true,
                        error: None,
                        error_type: None,
                    }
                }
                EnsureBlobOutcome::NoSuchBlob => {
                    tracing::warn!(
                        "ensure_blob_request: NO SUCH BLOB for peer {} blake3 {}",
                        node_id_short,
                        &blake3_hash[..16.min(blake3_hash.len())],
                    );
                    PeerMessage::EnsureBlobResponse {
                        id,
                        available: false,
                        error: Some(
                            "blob not found: this source has never seen this blake3 hash"
                                .to_string(),
                        ),
                        error_type: Some("blob_not_found".to_string()),
                    }
                }
                EnsureBlobOutcome::LocalFileMissing => {
                    tracing::error!(
                        "ensure_blob_request: LOCAL FILE MISSING for peer {} blake3 {}",
                        node_id_short,
                        &blake3_hash[..16.min(blake3_hash.len())],
                    );
                    PeerMessage::EnsureBlobResponse {
                        id,
                        available: false,
                        error: Some(
                            "local file missing: media_blob row exists but the local file/data is gone"
                                .to_string(),
                        ),
                        error_type: Some("blob_local_file_missing".to_string()),
                    }
                }
                EnsureBlobOutcome::Error(e) => {
                    tracing::error!(
                        "ensure_blob_request: FAIL for peer {} blake3 {}: {}",
                        node_id_short,
                        &blake3_hash[..16.min(blake3_hash.len())],
                        e,
                    );
                    PeerMessage::EnsureBlobResponse {
                        id,
                        available: false,
                        error: Some(format!("failed to ensure blob: {}", e)),
                        error_type: Some(e.error_type()),
                    }
                }
            };
            send_response(&mut send, &resp).await?;
        }

        PeerMessage::ComputeBlake3Request { id, blob_id } => {
            debug!(
                "compute blake3 request: {} from {}",
                &blob_id[..16.min(blob_id.len())],
                node_id_short
            );

            // require auth
            let _caller = match get_caller_for_peer(node_id_str).await {
                Some(c) => c,
                None => {
                    let resp = PeerMessage::ComputeBlake3Response {
                        id,
                        blake3: None,
                        error: Some("unauthorized: peer not registered".to_string()),
                        error_type: Some("unauthorized".to_string()),
                    };
                    send_response(&mut send, &resp).await?;
                    return Ok(());
                }
            };

            // compute blake3 hash for blob (also adds to FsStore)
            tracing::debug!(
                "ComputeBlake3Request: about to compute blake3 for blob_id={} from peer {}",
                blob_id,
                node_id_short
            );
            match blobz::ensure_blake3_hash(&blob_id).await {
                Ok(blake3) => {
                    let resp = PeerMessage::ComputeBlake3Response {
                        id,
                        blake3: Some(blake3),
                        error: None,
                        error_type: None,
                    };
                    send_response(&mut send, &resp).await?;
                }
                Err(e) => {
                    tracing::warn!(
                        "ComputeBlake3Request: ensure_blake3_hash failed for blob_id={}: {}",
                        blob_id,
                        e
                    );
                    let error_type = Some(e.error_type());
                    let resp = PeerMessage::ComputeBlake3Response {
                        id,
                        blake3: None,
                        error: Some(format!("failed to compute blake3: {}", e)),
                        error_type,
                    };
                    send_response(&mut send, &resp).await?;
                }
            }
        }

        // ignore responses sent to us (shouldn't happen)
        PeerMessage::ApiResponse { .. }
        | PeerMessage::HelloImageResponse { .. }
        | PeerMessage::EnsureBlobResponse { .. }
        | PeerMessage::ComputeBlake3Response { .. }
        | PeerMessage::ErrorResponse { .. } => {
            debug!("unexpected response message from {}", node_id_short);
        }
    }

    Ok(())
}

/// send a response message (no length prefix, read to end)
async fn send_response(
    send: &mut iroh::endpoint::SendStream,
    msg: &PeerMessage,
) -> Result<(), String> {
    let bytes =
        serde_json::to_vec(msg).map_err(|e| format!("failed to serialize response: {}", e))?;
    send.write_all(&bytes)
        .await
        .map_err(|e| format!("failed to write response: {}", e))?;
    send.finish()
        .map_err(|e| format!("failed to finish response: {}", e))?;
    Ok(())
}

/// send a length-prefixed message (for streaming responses)
async fn send_length_prefixed(
    send: &mut iroh::endpoint::SendStream,
    msg: &PeerMessage,
) -> Result<(), String> {
    let bytes =
        serde_json::to_vec(msg).map_err(|e| format!("failed to serialize message: {}", e))?;
    let len = bytes.len() as u32;
    send.write_all(&len.to_be_bytes())
        .await
        .map_err(|e| format!("failed to write length: {}", e))?;
    send.write_all(&bytes)
        .await
        .map_err(|e| format!("failed to write message: {}", e))?;
    Ok(())
}

/// check if a request is for a public endpoint (no auth required).
///
/// derives the answer from the offal route registry instead of a
/// hardcoded list — any route declared with `RouteAuth::Public` is
/// reachable without a registered peer. matches axum-style `{param}`
/// path templates against the literal incoming path.
fn is_public_endpoint(method: &str, path: &str) -> bool {
    use crate::api_registry::RouteAuth;

    let method_upper = method.to_uppercase();
    // strip query string before matching
    let path_only = path.split('?').next().unwrap_or(path);

    crate::offal::all_routes().iter().any(|route| {
        matches!(route.auth, RouteAuth::Public)
            && route.method.as_str() == method_upper
            && path_matches(route.path, path_only)
    })
}

/// match an offal route template (with `{param}` placeholders) against
/// a literal incoming path. each `{...}` segment matches exactly one
/// path segment.
fn path_matches(template: &str, actual: &str) -> bool {
    let t: Vec<&str> = template.trim_start_matches('/').split('/').collect();
    let a: Vec<&str> = actual.trim_start_matches('/').split('/').collect();
    if t.len() != a.len() {
        return false;
    }
    t.iter()
        .zip(a.iter())
        .all(|(tp, ap)| (tp.starts_with('{') && tp.ends_with('}')) || tp == ap)
}

/// get a Caller for a peer by their node_id
///
/// looks up the user associated with this peer's iroh node_id
/// and creates a Caller with their user_id and role. falls back to a
/// viewer-role placeholder for a peer we don't have a user account for but
/// have ourselves added as a remote (see `remotez::is_known_remote_peer`) -
/// enough to satisfy blob-serving requests (which don't check the caller's
/// role) without granting them a real account's privileges.
pub(crate) async fn get_caller_for_peer(node_id: &str) -> Option<Caller> {
    let service = UserService::new();
    // use repository directly via service's internal access
    match service.get_user_by_peer_node_id(node_id).await {
        crate::response::GrimoireResponse {
            success: true,
            data: Some(user),
            ..
        } => Some(Caller::new(&user.id, &user.username, user.role)),
        response
            if !response.success
                && !response.errors.is_empty()
                && response
                    .errors
                    .iter()
                    .all(|error| error.error_type == "user_not_found") =>
        {
            if crate::remotez::is_known_remote_peer(node_id).await {
                Some(Caller::new("guest", "remote-peer", UserRole::Viewer))
            } else {
                None
            }
        }
        response => {
            warn!(message = %response.message, "failed to resolve peer account");
            None
        }
    }
}

/// read a file to bytes
async fn read_file_to_bytes(path: &str) -> Result<Vec<u8>, String> {
    let mut file = File::open(path)
        .await
        .map_err(|e| format!("failed to open file: {}", e))?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)
        .await
        .map_err(|e| format!("failed to read file: {}", e))?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_is_public_endpoint() {
        assert!(is_public_endpoint("GET", "/api/hello"));
        assert!(is_public_endpoint("POST", "/api/auth/invite"));
        assert!(is_public_endpoint("POST", "/api/knock"));
        assert!(is_public_endpoint("GET", "/api/knock/status"));

        // the knock-accepted/device-linked callbacks must stay public -
        // they're what this file's connection-level trust rework (see
        // handle_incoming's doc comment) exists to keep reachable from a
        // peer we don't have any relationship with yet.
        assert!(is_public_endpoint("POST", "/api/internal/knock-accepted"));
        assert!(is_public_endpoint("POST", "/api/internal/device-linked"));

        // radio discovery routes — declared Public in offal::public::radio
        assert!(is_public_endpoint("GET", "/api/radio/info"));
        assert!(is_public_endpoint("GET", "/api/radio/stations"));

        assert!(!is_public_endpoint("GET", "/api/songs/query"));
        assert!(!is_public_endpoint("POST", "/api/albums/update"));
    }

    #[test]
    fn test_path_matches_with_params() {
        assert!(path_matches("/api/songs/{id}", "/api/songs/abc123"));
        assert!(!path_matches("/api/songs/{id}", "/api/songs"));
        assert!(!path_matches("/api/songs/{id}", "/api/songs/abc/extra"));
        assert!(path_matches("/api/x/{a}/y/{b}", "/api/x/1/y/2"));
    }
}
