use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    identity::PeerKey,
    peer::core::PeerError,
    record::{Ext, RecordLimits},
    social::MAX_UNIX_MILLIS,
};

pub(super) const CHAT_CONTENT_MAX: usize = 32 * 1024;
pub(super) const CHAT_QUOTE_MAX: usize = 140;
pub(super) const CHAT_EDIT_MAX: u8 = 10;
pub(super) const CHAT_EXT_MAX: usize = 2 * 1024;
pub(super) const CHAT_REACTIONS_PER_SENDER: usize = 16;
pub(super) const CHAT_REGISTERS_PER_SENDER: usize = 32;
const CHAT_REACTION_KEY_MAX: usize = 64;
const CHAT_NEEDS_MAX: usize = 8;
const CHAT_TAG_MAX: usize = 32;
const VERSION: u64 = 2;
const KNOWN_NEEDS: &[&str] = &["ext"];

fn derived(domain: &str, left: &str, right: &str) -> String {
    blake3::Hasher::new()
        .update(domain.as_bytes())
        .update(&[0])
        .update(left.as_bytes())
        .update(&[0])
        .update(right.as_bytes())
        .finalize()
        .to_hex()[..32]
        .to_owned()
}

fn peer_text(peer: &PeerKey) -> Result<String, PeerError> {
    peer.canonical_text()
        .map_err(|_| PeerError::Invalid("invalid chat identity"))
}

pub(crate) fn id(sender: &PeerKey, nonce: &str) -> Result<String, PeerError> {
    Ok(derived("haruspex/chat-id/v1", &peer_text(sender)?, nonce))
}

pub(crate) fn pair_thread(a: &PeerKey, b: &PeerKey) -> Result<String, PeerError> {
    let (a, b) = (peer_text(a)?, peer_text(b)?);
    let (first, second) = if a <= b { (a, b) } else { (b, a) };
    Ok(derived("haruspex/chat-thread/v1", &first, &second))
}

/// the id of a local friendship line: one per thread, line and moment.
pub(super) fn friendship_id(thread: &str, text: &str, at: crate::social::UnixMillis) -> String {
    derived(
        "haruspex/chat-friendship/v1",
        thread,
        &format!("{text}:{}", at.get()),
    )
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct ChatContent {
    v: u64,
    pub(super) nonce: String,
    pub(super) at: i64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    needs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) ext: Option<Ext>,
    #[serde(flatten)]
    pub(super) kind: Kind,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(super) enum Kind {
    Text {
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reply: Option<Reply>,
    },
    React {
        to: String,
        key: String,
        on: bool,
    },
    Edit {
        of: String,
        rev: u8,
        text: String,
    },
    Delete {
        of: String,
    },
    Read {
        to: String,
    },
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Reply {
    pub(super) to: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) quote: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct EditState {
    pub(super) rev: u8,
    pub(super) at: i64,
    pub(super) nonce: String,
}

impl Kind {
    pub(super) fn target(&self, sender: &PeerKey) -> Result<Option<String>, PeerError> {
        Ok(match self {
            Self::Text { .. } => None,
            Self::Edit { of, .. } | Self::Delete { of } => Some(id(sender, of)?),
            Self::React { to, .. } | Self::Read { to } => Some(to.clone()),
        })
    }
}

impl ChatContent {
    pub(super) fn react(nonce: String, at: i64, to: &str, key: &str, on: bool) -> Self {
        Self {
            v: VERSION,
            nonce,
            at,
            needs: Vec::new(),
            ext: None,
            kind: Kind::React {
                to: to.to_owned(),
                key: key.to_owned(),
                on,
            },
        }
    }

    pub(super) fn text(nonce: String, at: i64, text: &str) -> Self {
        Self {
            v: VERSION,
            nonce,
            at,
            needs: Vec::new(),
            ext: None,
            kind: Kind::Text {
                text: text.to_owned(),
                reply: None,
            },
        }
    }

    pub(super) fn edit(nonce: String, at: i64, of: &str, rev: u8, text: &str) -> Self {
        Self {
            v: VERSION,
            nonce,
            at,
            needs: Vec::new(),
            ext: None,
            kind: Kind::Edit {
                of: of.to_owned(),
                rev,
                text: text.to_owned(),
            },
        }
    }

    pub(super) fn delete(nonce: String, at: i64, of: &str) -> Self {
        Self {
            v: VERSION,
            nonce,
            at,
            needs: Vec::new(),
            ext: None,
            kind: Kind::Delete { of: of.to_owned() },
        }
    }

    pub(super) fn read(nonce: String, at: i64, to: &str) -> Self {
        Self {
            v: VERSION,
            nonce,
            at,
            needs: Vec::new(),
            ext: None,
            kind: Kind::Read { to: to.to_owned() },
        }
    }

    pub(super) fn encode(&self) -> Result<Vec<u8>, PeerError> {
        if self.v != VERSION {
            return Err(PeerError::Invalid(
                "unsupported outgoing chat content version",
            ));
        }
        let bytes = serde_json::to_vec(self)?;
        if bytes.len() > CHAT_CONTENT_MAX {
            return Err(PeerError::Invalid(
                "encoded chat content exceeds its byte limit",
            ));
        }
        Ok(bytes)
    }
}

pub(super) enum Parsed {
    Dropped,
    Unknown,
    Known(ChatContent),
}

pub(super) fn parse(body: &[u8], text_max: usize) -> Parsed {
    if body.len() > CHAT_CONTENT_MAX {
        return Parsed::Dropped;
    }
    let Ok(value) = serde_json::from_slice::<Value>(body) else {
        return Parsed::Dropped;
    };
    parse_value(value, text_max).unwrap_or(Parsed::Dropped)
}

fn parse_value(mut value: Value, text_max: usize) -> Option<Parsed> {
    let version = value.get("v")?.as_f64().filter(|v| v.fract() == 0.0)?;
    if version != VERSION as f64 {
        return (version > VERSION as f64).then_some(Parsed::Unknown);
    }
    let kind = value.get("kind")?.as_str()?;
    let at = safe_integer(value.get("at")?)?;
    if !hex_id(value.get("nonce")?.as_str()?) || at < 0 || !tag(kind) {
        return None;
    }
    if let Some(needs) = value.get("needs") {
        let needs = needs.as_array()?;
        if needs.len() > CHAT_NEEDS_MAX || !needs.iter().all(|v| v.as_str().is_some_and(tag)) {
            return None;
        }
        if needs
            .iter()
            .any(|v| !v.as_str().is_some_and(|name| KNOWN_NEEDS.contains(&name)))
        {
            return Some(Parsed::Unknown);
        }
    }
    if !matches!(kind, "text" | "react" | "edit" | "delete" | "read") {
        return Some(Parsed::Unknown);
    }
    if let Some(ext) = value.get("ext") {
        if !ext.is_object()
            || !RecordLimits::new(CHAT_EXT_MAX, RecordLimits::DEFAULT.max_depth).contains(ext)
        {
            return None;
        }
    }
    // optional fields may be absent, but explicit null is not their wire type.
    if kind == "text"
        && value.get("reply").is_some_and(|reply| {
            !reply.is_object() || reply.get("quote").is_some_and(|quote| !quote.is_string())
        })
    {
        return None;
    }
    if kind == "edit" {
        let rev = safe_integer(value.get("rev")?)?;
        if !(1..=i64::from(CHAT_EDIT_MAX)).contains(&rev) {
            return None;
        }
        value["rev"] = Value::from(rev);
    }
    value["v"] = Value::from(VERSION);
    value["at"] = Value::from(at);
    let content: ChatContent = serde_json::from_value(value).ok()?;
    let valid_text = |text: &str| !text.trim().is_empty() && text.chars().count() <= text_max;
    let valid = match &content.kind {
        Kind::Text { text, reply } => {
            valid_text(text)
                && reply.as_ref().is_none_or(|reply| {
                    hex_id(&reply.to)
                        && reply
                            .quote
                            .as_ref()
                            .is_none_or(|quote| quote.chars().count() <= CHAT_QUOTE_MAX)
                })
        }
        Kind::React { to, key, .. } => hex_id(to) && valid_reaction_key(key),
        Kind::Edit { of, text, .. } => hex_id(of) && valid_text(text),
        Kind::Delete { of } => hex_id(of),
        Kind::Read { to } => hex_id(to),
    };
    valid.then_some(Parsed::Known(content))
}

fn safe_integer(value: &Value) -> Option<i64> {
    let number = value.as_f64()?;
    (number.fract() == 0.0 && number.abs() <= MAX_UNIX_MILLIS as f64).then_some(number as i64)
}

fn tag(value: &str) -> bool {
    (1..=CHAT_TAG_MAX).contains(&value.chars().count())
}

pub(super) fn valid_reaction_key(key: &str) -> bool {
    key.len() <= CHAT_REACTION_KEY_MAX
        && !key.trim().is_empty()
        && !key.chars().any(char::is_control)
}

pub(super) fn hex_id(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub(super) fn nonce(body: &[u8]) -> String {
    serde_json::from_slice::<Value>(body)
        .ok()
        .and_then(|value| {
            value
                .get("nonce")?
                .as_str()
                .filter(|nonce| hex_id(nonce))
                .map(str::to_owned)
        })
        .unwrap_or_else(|| blake3::hash(body).to_hex().to_string())
}
