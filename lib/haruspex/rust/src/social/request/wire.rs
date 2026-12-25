//! json bodies of the direct friend messages; mirrors the ts `wire-messages` module and the
//! protocol wire types (a test decodes every body through the protocol codec).

use serde_json::{json, Map, Value};

use crate::identity::PeerKey;

use super::super::{Introduction, SocialError};

pub const REQUEST_INTRODUCTION_KEY: &str = "haruspex.request_introduction";

// the request wire does not carry the claim yet (waiting on the owner), so only tests call these.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) const APP_CLAIM_MAX: usize = 8;
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) const APP_CLAIM_ID_MAX_CHARS: usize = 64;

/// the app ids a friend request claims: the registered app ids (from the inbox registry) that are
/// short, deduped, sorted by byte order and capped. the one place that decides what is claimed, so
/// a later settings switch can gate it.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn claimed_apps<'a>(registered: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let ids: std::collections::BTreeSet<&str> = registered
        .into_iter()
        .filter(|app| !app.is_empty() && app.chars().count() <= APP_CLAIM_ID_MAX_CHARS)
        .collect();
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
