//! direct app administration frames; the bridge owns command decoding and authorization.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use zod_gen::{zod_literal, zod_object, ZodGenerator, ZodSchema};

use super::super::{KindEntry, RegisteredKind};

pub(crate) const METHOD: &str = "admin";
const REQUEST: &str = "haruspex:admin-request";
const REPLY: &str = "haruspex:admin-reply";
pub(crate) const VERSION: u8 = 1;

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", deny_unknown_fields)]
pub(crate) enum AdminMessage {
    #[serde(rename = "haruspex:admin-request")]
    Request {
        v: u8,
        method: String,
        params: Value,
    },
    #[serde(rename = "haruspex:admin-reply")]
    Reply { v: u8, result: AdminResult },
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum AdminResult {
    Ok { value: Value },
    Unavailable,
}

impl RegisteredKind for AdminMessage {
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

impl AdminMessage {
    fn check(&self) -> Result<(), serde_json::Error> {
        match self {
            Self::Request { v, method, params }
                if *v == VERSION && method == METHOD && params.is_object() =>
            {
                Ok(())
            }
            Self::Reply { v, .. } if *v == VERSION => Ok(()),
            _ => Err(serde::de::Error::custom("unsupported admin frame")),
        }
    }
}

fn decode(value: Value) -> Result<AdminMessage, serde_json::Error> {
    let message: AdminMessage = serde_json::from_value(value)?;
    message.check()?;
    Ok(message)
}

fn encode(message: &AdminMessage) -> Result<Value, serde_json::Error> {
    message.check()?;
    serde_json::to_value(message)
}

pub(crate) const KINDS: &[KindEntry<AdminMessage>] = &[
    KindEntry::haruspex(REQUEST, true, VERSION, decode, encode),
    KindEntry::haruspex(REPLY, false, VERSION, decode, encode),
];

struct AdminRequestWire;
struct AdminReplyWire;

fn schema(kind: &str, fields: &[(&str, &str)]) -> String {
    let tag = zod_literal(kind);
    let version = format!("z.literal({VERSION})");
    let mut envelope = vec![("type", tag.as_str()), ("v", version.as_str())];
    envelope.extend_from_slice(fields);
    format!("{}.strict()", zod_object(&envelope))
}

impl ZodSchema for AdminRequestWire {
    fn zod_schema() -> String {
        schema(
            REQUEST,
            &[
                ("method", &zod_literal(METHOD)),
                ("params", "z.record(z.string(), z.unknown())"),
            ],
        )
    }
}

impl ZodSchema for AdminReplyWire {
    fn zod_schema() -> String {
        schema(
            REPLY,
            &[(
                "result",
                "z.discriminatedUnion('status', [z.object({ status: z.literal('ok'), value: z.unknown() }).strict(), z.object({ status: z.literal('unavailable') }).strict()])",
            )],
        )
    }
}

pub(crate) fn register_types(generator: &mut ZodGenerator) {
    generator.add_schema::<AdminReplyWire>("RemoteAdminReply");
    generator.add_schema::<AdminRequestWire>("RemoteAdminRequest");
}
