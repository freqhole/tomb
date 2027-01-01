//! direct, versioned checks and removal of the caller's exact app grant.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use zod_gen::{zod_literal, zod_object, ZodGenerator, ZodSchema};

use super::super::{KindEntry, RegisteredKind};

const LEAVE_REQUEST: &str = "haruspex:app-leave-request";
const LEAVE_REPLY: &str = "haruspex:app-leave-reply";
const ACCESS_REQUEST: &str = "haruspex:app-access-request";
const ACCESS_REPLY: &str = "haruspex:app-access-reply";
const FRIEND_STATUS_REQUEST: &str = "haruspex:friend-status-request";
const FRIEND_STATUS_REPLY: &str = "haruspex:friend-status-reply";
pub(crate) const VERSION: u8 = 1;
pub(crate) const MAX_APP_ID_CHARS: usize = 256;
const MAX_REQUEST_ID_CHARS: usize = 128;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all_fields = "camelCase", deny_unknown_fields)]
pub(crate) enum MembershipMessage {
    #[serde(rename = "haruspex:app-leave-request")]
    LeaveRequest {
        v: u8,
        request_id: String,
        app: String,
    },
    #[serde(rename = "haruspex:app-leave-reply")]
    LeaveReply {
        v: u8,
        request_id: String,
        app: String,
        left: bool,
    },
    #[serde(rename = "haruspex:app-access-request")]
    AccessRequest {
        v: u8,
        request_id: String,
        app: String,
    },
    #[serde(rename = "haruspex:app-access-reply")]
    AccessReply {
        v: u8,
        request_id: String,
        app: String,
        has_access: bool,
    },
    #[serde(rename = "haruspex:friend-status-request")]
    FriendStatusRequest { v: u8, request_id: String },
    #[serde(rename = "haruspex:friend-status-reply")]
    FriendStatusReply {
        v: u8,
        request_id: String,
        still_friends: bool,
    },
}

impl RegisteredKind for MembershipMessage {
    fn message_type(&self) -> &str {
        match self {
            Self::LeaveRequest { .. } => LEAVE_REQUEST,
            Self::LeaveReply { .. } => LEAVE_REPLY,
            Self::AccessRequest { .. } => ACCESS_REQUEST,
            Self::AccessReply { .. } => ACCESS_REPLY,
            Self::FriendStatusRequest { .. } => FRIEND_STATUS_REQUEST,
            Self::FriendStatusReply { .. } => FRIEND_STATUS_REPLY,
        }
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}

impl MembershipMessage {
    pub(crate) fn route(&self) -> (&str, Option<&str>) {
        match self {
            Self::LeaveRequest {
                request_id, app, ..
            }
            | Self::LeaveReply {
                request_id, app, ..
            }
            | Self::AccessRequest {
                request_id, app, ..
            }
            | Self::AccessReply {
                request_id, app, ..
            } => (request_id, Some(app.as_str())),
            Self::FriendStatusRequest { request_id, .. }
            | Self::FriendStatusReply { request_id, .. } => (request_id, None),
        }
    }

    fn check(&self) -> Result<(), serde_json::Error> {
        let v = match self {
            Self::LeaveRequest { v, .. }
            | Self::LeaveReply { v, .. }
            | Self::AccessRequest { v, .. }
            | Self::AccessReply { v, .. }
            | Self::FriendStatusRequest { v, .. }
            | Self::FriendStatusReply { v, .. } => *v,
        };
        let (id, app) = self.route();
        if v != VERSION
            || id.is_empty()
            || id.chars().count() > MAX_REQUEST_ID_CHARS
            || app.is_some_and(|app| app.is_empty() || app.chars().count() > MAX_APP_ID_CHARS)
        {
            return Err(serde::de::Error::custom("invalid app membership frame"));
        }
        Ok(())
    }
}

fn decode(value: Value) -> Result<MembershipMessage, serde_json::Error> {
    let message: MembershipMessage = serde_json::from_value(value)?;
    message.check()?;
    Ok(message)
}

fn encode(message: &MembershipMessage) -> Result<Value, serde_json::Error> {
    message.check()?;
    serde_json::to_value(message)
}

pub(crate) const KINDS: &[KindEntry<MembershipMessage>] = &[
    KindEntry::haruspex(LEAVE_REQUEST, true, VERSION, decode, encode),
    KindEntry::haruspex(LEAVE_REPLY, false, VERSION, decode, encode),
    KindEntry::haruspex(ACCESS_REQUEST, true, VERSION, decode, encode),
    KindEntry::haruspex(ACCESS_REPLY, false, VERSION, decode, encode),
    KindEntry::haruspex(FRIEND_STATUS_REQUEST, true, VERSION, decode, encode),
    KindEntry::haruspex(FRIEND_STATUS_REPLY, false, VERSION, decode, encode),
];

fn schema(kind: &str, reply: Option<&str>) -> String {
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
    if let Some(field) = reply {
        fields.push((field, "z.boolean()"));
    }
    format!("{}.strict()", zod_object(&fields))
}

struct AppLeaveRequestWire;
struct AppLeaveReplyWire;
struct AppAccessRequestWire;
struct AppAccessReplyWire;
struct FriendStatusRequestWire;
struct FriendStatusReplyWire;

impl ZodSchema for AppLeaveRequestWire {
    fn zod_schema() -> String {
        schema(LEAVE_REQUEST, None)
    }
}

impl ZodSchema for AppLeaveReplyWire {
    fn zod_schema() -> String {
        schema(LEAVE_REPLY, Some("left"))
    }
}

impl ZodSchema for AppAccessRequestWire {
    fn zod_schema() -> String {
        schema(ACCESS_REQUEST, None)
    }
}

impl ZodSchema for AppAccessReplyWire {
    fn zod_schema() -> String {
        schema(ACCESS_REPLY, Some("hasAccess"))
    }
}

impl ZodSchema for FriendStatusRequestWire {
    fn zod_schema() -> String {
        let tag = zod_literal(FRIEND_STATUS_REQUEST);
        let version = format!("z.literal({VERSION})");
        let id = format!(
            "z.string().refine(s => [...s].length >= 1 && [...s].length <= {MAX_REQUEST_ID_CHARS})"
        );
        let fields = [
            ("type", tag.as_str()),
            ("v", version.as_str()),
            ("requestId", id.as_str()),
        ];
        format!("{}.strict()", zod_object(&fields))
    }
}

impl ZodSchema for FriendStatusReplyWire {
    fn zod_schema() -> String {
        let tag = zod_literal(FRIEND_STATUS_REPLY);
        let version = format!("z.literal({VERSION})");
        let id = format!(
            "z.string().refine(s => [...s].length >= 1 && [...s].length <= {MAX_REQUEST_ID_CHARS})"
        );
        let fields = [
            ("type", tag.as_str()),
            ("v", version.as_str()),
            ("requestId", id.as_str()),
            ("stillFriends", "z.boolean()"),
        ];
        format!("{}.strict()", zod_object(&fields))
    }
}

pub(crate) fn register_types(generator: &mut ZodGenerator) {
    generator.add_schema::<AppAccessReplyWire>("AppAccessReply");
    generator.add_schema::<AppAccessRequestWire>("AppAccessRequest");
    generator.add_schema::<AppLeaveReplyWire>("AppLeaveReply");
    generator.add_schema::<AppLeaveRequestWire>("AppLeaveRequest");
    generator.add_schema::<FriendStatusReplyWire>("FriendStatusReply");
    generator.add_schema::<FriendStatusRequestWire>("FriendStatusRequest");
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn membership_requests_refuse_identity_fields_and_unsupported_versions() {
        for kind in [LEAVE_REQUEST, ACCESS_REQUEST] {
            let request = json!({"type": kind, "v": VERSION, "requestId": "r", "app": "wall"});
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
}
