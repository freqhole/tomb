//! the mutuals lookup wire shapes ("also knows fritzi"): the ticket a requester attaches to a
//! direct friend request or an app knock, and the direct query and reply between friends. a
//! hand-written twin of ts `social/friend/schema.ts`; both read `fixtures/protocol/mutuals`.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::super::{KindEntry, RegisteredKind};
use crate::identity::signing::{base64url_decode, Signature};

pub(crate) const MUTUALS_QUERY: &str = "haruspex:mutuals-query";
pub(crate) const MUTUALS_REPLY: &str = "haruspex:mutuals-reply";
pub(crate) const MUTUALS_VERSION: u8 = 1;
/// items in every query and answers in every reply, dummies included.
pub(crate) const MUTUALS_BATCH: usize = 16;
const MAX_REQUEST_ID_CHARS: usize = 64;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

/// one lookup ticket: the handle only a holder of the requester's mutuals key can recognize,
/// signed by the sending device for one audience.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "TicketFields")]
pub(crate) struct MutualsTicket {
    pub v: u8,
    pub nonce: String,
    pub handle: String,
    pub exp: u64,
    pub sig: Signature,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TicketFields {
    v: u8,
    nonce: String,
    handle: String,
    exp: u64,
    sig: Signature,
}

impl TryFrom<TicketFields> for MutualsTicket {
    type Error = &'static str;

    fn try_from(fields: TicketFields) -> Result<Self, Self::Error> {
        let sized =
            |text: &str, len| base64url_decode(text).is_some_and(|bytes| bytes.len() == len);
        if fields.v != MUTUALS_VERSION
            || !sized(&fields.nonce, 16)
            || !sized(&fields.handle, 32)
            || fields.exp > MAX_SAFE_INTEGER
        {
            return Err("invalid mutuals ticket");
        }
        Ok(Self {
            v: fields.v,
            nonce: fields.nonce,
            handle: fields.handle,
            exp: fields.exp,
            sig: fields.sig,
        })
    }
}

impl MutualsTicket {
    pub(crate) fn read(value: &Value) -> Option<Self> {
        Self::deserialize(value).ok()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all_fields = "camelCase", deny_unknown_fields)]
pub(crate) enum MutualsMessage {
    #[serde(rename = "haruspex:mutuals-query")]
    Query {
        v: u8,
        request_id: String,
        items: Vec<MutualsTicket>,
    },
    #[serde(rename = "haruspex:mutuals-reply")]
    Reply {
        v: u8,
        request_id: String,
        known: Vec<bool>,
    },
}

impl RegisteredKind for MutualsMessage {
    fn message_type(&self) -> &str {
        match self {
            Self::Query { .. } => MUTUALS_QUERY,
            Self::Reply { .. } => MUTUALS_REPLY,
        }
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}

impl MutualsMessage {
    pub(crate) fn request_id(&self) -> &str {
        match self {
            Self::Query { request_id, .. } | Self::Reply { request_id, .. } => request_id,
        }
    }

    fn check(&self) -> Result<(), serde_json::Error> {
        let (v, len) = match self {
            Self::Query { v, items, .. } => (*v, items.len()),
            Self::Reply { v, known, .. } => (*v, known.len()),
        };
        let id = self.request_id();
        if v != MUTUALS_VERSION
            || len != MUTUALS_BATCH
            || !(1..=MAX_REQUEST_ID_CHARS).contains(&id.len())
            || !id.bytes().all(|byte| (0x21..=0x7e).contains(&byte))
        {
            return Err(serde::de::Error::custom("invalid mutuals frame"));
        }
        Ok(())
    }
}

fn decode(value: Value) -> Result<MutualsMessage, serde_json::Error> {
    let message: MutualsMessage = serde_json::from_value(value)?;
    message.check()?;
    Ok(message)
}

fn encode(message: &MutualsMessage) -> Result<Value, serde_json::Error> {
    message.check()?;
    serde_json::to_value(message)
}

pub(crate) const KINDS: &[KindEntry<MutualsMessage>] = &[
    KindEntry::haruspex(MUTUALS_QUERY, true, MUTUALS_VERSION, decode, encode),
    KindEntry::haruspex(MUTUALS_REPLY, false, MUTUALS_VERSION, decode, encode),
];

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::*;
    use crate::protocol::{decode_with_registry, encode_with_registry, RegisteredMessage};

    const FIXTURE: &str = include_str!("../../../../fixtures/protocol/mutuals/messages.json");

    fn built(case: &Value, ticket: &Value) -> Value {
        let mut input = case["input"].clone();
        if let Some(items) = case.get("items") {
            let count = items["count"].as_u64().unwrap() as usize;
            let mut list = vec![ticket.clone(); count];
            if let Some(first) = items["first"].as_object() {
                for (key, value) in first {
                    list[0][key] = value.clone();
                }
            }
            input["items"] = json!(list);
        }
        input
    }

    #[test]
    fn mutuals_kinds_match_the_fixture() {
        let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
        let ticket = &fixture["ticket"];
        for case in fixture["valid"].as_array().unwrap() {
            let input = built(case, ticket);
            let decoded = decode_with_registry(input.clone(), KINDS)
                .unwrap_or_else(|error| panic!("{}: {error}", case["name"]));
            assert!(matches!(decoded, RegisteredMessage::Registered(_)));
            assert_eq!(encode_with_registry(&decoded, KINDS).unwrap(), input);
        }
        for case in fixture["invalid"].as_array().unwrap() {
            assert!(
                decode_with_registry(built(case, ticket), KINDS).is_err(),
                "{}",
                case["name"]
            );
        }
        for case in fixture["unsupported"].as_array().unwrap() {
            let decoded = decode_with_registry(built(case, ticket), KINDS).unwrap();
            assert!(
                matches!(decoded, RegisteredMessage::Unsupported(_)),
                "{}",
                case["name"]
            );
        }
    }
}
