//! json bodies of the direct friend messages; mirrors the ts `wire-messages` module and the
//! protocol wire types (a test decodes every body through the protocol codec).

use serde_json::{json, Map, Value};

use crate::identity::PeerKey;

use super::super::{Introduction, SocialError};
use super::tickets::{inline_tickets, ticket_count, FRIEND_TICKETS_MAX_BYTES};

pub const REQUEST_INTRODUCTION_KEY: &str = "haruspex.request_introduction";

pub(crate) const REQUEST_APPS_KEY: &str = "haruspex.request_apps";
pub(crate) const APP_CLAIM_MAX: usize = 8;
pub(crate) const APP_CLAIM_ID_MAX_CHARS: usize = 64;

fn valid_app_id(id: &str) -> bool {
    !id.is_empty() && id.chars().take(APP_CLAIM_ID_MAX_CHARS + 1).count() <= APP_CLAIM_ID_MAX_CHARS
}

pub(crate) fn request_apps(hint: Option<&Value>) -> Vec<&str> {
    let mut apps = Vec::new();
    for id in hint
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .take(APP_CLAIM_MAX)
        .filter_map(Value::as_str)
        .filter(|id| valid_app_id(id))
    {
        if !apps.contains(&id) {
            apps.push(id);
        }
    }
    apps
}

/// the app ids a friend request claims: the registered app ids (from the inbox registry) that are
/// short, deduped, sorted by JavaScript string order and capped. the one place that decides what
/// is claimed, so a later settings switch can gate it.
pub(crate) fn claimed_apps<'a>(registered: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut ids: Vec<_> = registered
        .into_iter()
        .filter(|app| valid_app_id(app))
        .collect();
    ids.sort_unstable_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    ids.dedup();
    ids.into_iter()
        .take(APP_CLAIM_MAX)
        .map(str::to_owned)
        .collect()
}

/// the profile fields a direct message may carry; a missing profile sends an empty name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SenderProfile {
    pub name: String,
    pub bio: Option<String>,
    pub avatar: Option<String>,
    pub accent: Option<i64>,
}

fn peer_text(peer: &PeerKey) -> Result<String, SocialError> {
    peer.canonical_text()
        .map_err(|_| SocialError::InvalidRecord {
            field: "from".to_owned(),
            reason: "invalid peer".to_owned(),
        })
}

fn profile_fields(body: &mut Map<String, Value>, profile: Option<&SenderProfile>) {
    body.insert(
        "fromUsername".to_owned(),
        json!(profile.map_or("", |profile| profile.name.as_str())),
    );
    let Some(profile) = profile else { return };
    if let Some(bio) = &profile.bio {
        body.insert("bio".to_owned(), json!(bio));
    }
    // the direct wire carries only inline avatars; a content-addressed avatar is not sent.
    if let Some(avatar) = profile
        .avatar
        .as_ref()
        .filter(|avatar| !avatar.starts_with("blake3:"))
    {
        body.insert("avatarDataUrl".to_owned(), json!(avatar));
    }
    if let Some(accent) = profile.accent {
        body.insert("accentColor".to_owned(), json!(accent));
    }
}

pub fn friend_request_body(
    from: &PeerKey,
    introduction: &Introduction,
    request_id: &str,
    sent_at: i64,
    expires_at: i64,
) -> Result<Value, SocialError> {
    let profile = SenderProfile {
        name: introduction.name.clone(),
        bio: introduction.bio.clone(),
        avatar: introduction.avatar.clone(),
        accent: introduction.accent,
    };
    let mut body = Map::new();
    body.insert("type".to_owned(), json!("friend-request"));
    body.insert("v".to_owned(), json!(1));
    body.insert("fromNodeId".to_owned(), json!(peer_text(from)?));
    profile_fields(&mut body, Some(&profile));
    body.insert("requestId".to_owned(), json!(request_id));
    body.insert("sentAt".to_owned(), json!(sent_at));
    body.insert("expiresAt".to_owned(), json!(expires_at));
    if let Some(message) = &introduction.message {
        body.insert("message".to_owned(), json!(message));
    }
    Ok(Value::Object(body))
}

/// an accept carries the responder's profile; a reject carries nothing but the identifiers.
pub fn friend_outcome_body(
    from: &PeerKey,
    accepted: bool,
    profile: Option<&SenderProfile>,
    request_id: &str,
    resolved_at: i64,
    request_deadline: Option<i64>,
) -> Result<Value, SocialError> {
    let mut body = Map::new();
    body.insert(
        "type".to_owned(),
        json!(if accepted {
            "friend-accept"
        } else {
            "friend-reject"
        }),
    );
    body.insert("v".to_owned(), json!(1));
    body.insert("fromNodeId".to_owned(), json!(peer_text(from)?));
    if accepted {
        profile_fields(&mut body, profile);
    }
    body.insert("requestId".to_owned(), json!(request_id));
    body.insert("resolvedAt".to_owned(), json!(resolved_at));
    if let Some(deadline) = request_deadline {
        body.insert("requestDeadline".to_owned(), json!(deadline));
    }
    Ok(Value::Object(body))
}

/// inlines what fits of `bundles` (the sender's seal ticket bundles, one per active device) as the
/// body's optional `tickets`, outside the signed statement, within [`FRIEND_TICKETS_MAX_BYTES`]
/// and the current suite first. returns the number of tickets left for the direct
/// `haruspex:seal-tickets` exchange. a body with nothing inlined gets no `tickets` field.
pub fn attach_tickets(body: &mut Value, bundles: &[Value], current_suite: &str) -> usize {
    let inlined = inline_tickets(bundles, Some(current_suite), FRIEND_TICKETS_MAX_BYTES);
    let left = ticket_count(bundles) - ticket_count(&inlined);
    if let (Some(object), false) = (body.as_object_mut(), inlined.is_empty()) {
        object.insert("tickets".to_owned(), Value::Array(inlined));
    }
    left
}
