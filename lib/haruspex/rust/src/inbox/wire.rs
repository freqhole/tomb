//! inbox-owned schemas for TypeScript generation.

use zod_gen::{zod_array, zod_enum, zod_number, zod_object, zod_string, ZodGenerator, ZodSchema};

use crate::acl::Role;
use crate::identity::PeerKey;
use super::{InboxItem, InboxItemBody};

impl ZodSchema for InboxItemBody {
    fn zod_schema() -> String {
        let optional_string = format!("{}.nullable()", zod_string());
        let summary = format!("{}.passthrough()", zod_object(&[
            ("title", &zod_string()),
            ("subtitle", &optional_string),
            ("thumbnail", &optional_string),
            ("message", &optional_string),
        ]));
        let resource = format!("{}.passthrough()", zod_object(&[
            ("kind", "z.literal('resource')"),
            ("resource", &zod_string()),
            ("role", &Role::zod_schema()),
        ]));
        let group = format!("{}.passthrough()", zod_object(&[
            ("kind", "z.literal('group')"),
            ("group", &zod_string()),
        ]));
        let offer = format!("z.union([{resource}, {group}]).nullable()");
        let link = format!("{}.passthrough()", zod_object(&[
            ("target", &zod_enum(&["app", "web"])),
            ("url", &zod_string()),
        ]));
        let expiry = format!("{}.int().nonnegative().max(Number.MAX_SAFE_INTEGER)", zod_number());
        format!("{}.passthrough()", zod_object(&[
            ("kind", &format!("{}.min(1)", zod_string())),
            ("app", &format!("{}.min(1)", zod_string())),
            ("from", &PeerKey::zod_schema()),
            ("to", &zod_array(&PeerKey::zod_schema())),
            ("summary", &summary),
            ("offer", &offer),
            ("open", &zod_array(&link)),
            ("actions", &zod_array(&zod_enum(&["accept", "decline", "dismiss", "open"]))),
            ("state", &zod_enum(&["new", "seen", "accepted", "declined", "dismissed"])),
            ("expires_at", &expiry),
        ]))
    }
}

pub fn register_types(generator: &mut ZodGenerator) {
    generator.add_schema::<InboxItemBody>("InboxItemBody");
    generator.add_schema::<InboxItem>("InboxItem");
}
