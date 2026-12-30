//! direct, versioned removal of the live caller's exact app grant.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use zod_gen::{zod_literal, zod_object, ZodGenerator, ZodSchema};

use super::super::{KindEntry, RegisteredKind};

const REQUEST: &str = "haruspex:app-leave-request";
const REPLY: &str = "haruspex:app-leave-reply";
pub(crate) const VERSION: u8 = 1;
pub(crate) const MAX_APP_ID_CHARS: usize = 256;
const MAX_REQUEST_ID_CHARS: usize = 128;

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all_fields = "camelCase", deny_unknown_fields)]
pub(crate) enum LeaveMessage {
    #[serde(rename = "haruspex:app-leave-request")]
    Request {
        v: u8,
        request_id: String,
        app: String,
    },
    #[serde(rename = "haruspex:app-leave-reply")]
    Reply {
        v: u8,
        request_id: String,
        app: String,
        left: bool,
    },
}

impl RegisteredKind for LeaveMessage {
    fn message_type(&self) -> &str {
        match self {
            Self::Request { .. } => REQUEST,
            Self::Reply { .. } => REPLY,
        }
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}

impl LeaveMessage {
    fn check(&self) -> Result<(), serde_json::Error> {
        let (v, id, app) = match self {
            Self::Request { v, request_id, app }
            | Self::Reply {
                v, request_id, app, ..
            } => (*v, request_id, app),
        };
        if v != VERSION
            || id.is_empty()
            || id.chars().count() > MAX_REQUEST_ID_CHARS
            || app.is_empty()
            || app.chars().count() > MAX_APP_ID_CHARS
        {
            return Err(serde::de::Error::custom("invalid app leave frame"));
        }
        Ok(())
    }
}

fn decode(value: Value) -> Result<LeaveMessage, serde_json::Error> {
    let message: LeaveMessage = serde_json::from_value(value)?;
    message.check()?;
    Ok(message)
}

fn encode(message: &LeaveMessage) -> Result<Value, serde_json::Error> {
    message.check()?;
    serde_json::to_value(message)
}

pub(crate) const KINDS: &[KindEntry<LeaveMessage>] = &[
    KindEntry::haruspex(REQUEST, true, VERSION, decode, encode),
    KindEntry::haruspex(REPLY, false, VERSION, decode, encode),
];

fn schema(kind: &str, reply: bool) -> String {
    let tag = zod_literal(kind);
    let version = format!("z.literal({VERSION})");
    let bounded =
        |max| format!("z.string().refine(s => [...s].length >= 1 && [...s].length <= {max})");
    let id = bounded(MAX_REQUEST_ID_CHARS);
    let app = bounded(MAX_APP_ID_CHARS);
    let mut fields = vec![
        ("type", tag.as_str()),
        ("v", version.as_str()),
        ("requestId", id.as_str()),
        ("app", app.as_str()),
    ];
    if reply {
        fields.push(("left", "z.boolean()"));
    }
    format!("{}.strict()", zod_object(&fields))
}

struct AppLeaveRequestWire;
struct AppLeaveReplyWire;

impl ZodSchema for AppLeaveRequestWire {
    fn zod_schema() -> String {
        schema(REQUEST, false)
    }
}

impl ZodSchema for AppLeaveReplyWire {
    fn zod_schema() -> String {
        schema(REPLY, true)
    }
}

pub(crate) fn register_types(generator: &mut ZodGenerator) {
    generator.add_schema::<AppLeaveReplyWire>("AppLeaveReply");
    generator.add_schema::<AppLeaveRequestWire>("AppLeaveRequest");
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn app_leave_codec_refuses_identity_fields_and_unsupported_versions() {
        let request = json!({"type": REQUEST, "v": VERSION, "requestId": "r", "app": "wall"});
        assert_eq!(encode(&decode(request.clone()).unwrap()).unwrap(), request);
        for (field, value) in [
            ("identity", json!("member")),
            ("v", json!(2)),
            ("app", json!("")),
            ("requestId", json!("")),
        ] {
            let mut invalid = request.clone();
            invalid[field] = value;
            assert!(decode(invalid).is_err());
        }
    }
}
