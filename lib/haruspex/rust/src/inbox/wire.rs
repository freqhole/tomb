//! inbox-owned schemas for TypeScript generation.

use zod_gen::{zod_array, zod_enum, zod_number, zod_object, zod_string, ZodGenerator, ZodSchema};

use super::{AppRelay, InboxItem, InboxItemBody, InboxItemDelivery};
use crate::acl::Role;
use crate::identity::PeerKey;
use crate::record::{Ext, Extra};

fn shared_fields() -> String {
    let optional_string = format!("{}.nullable()", zod_string());
    let summary = format!(
        "{}.passthrough()",
        zod_object(&[
            ("title", zod_string()),
            ("subtitle", &optional_string),
            ("thumbnail", &optional_string),
            ("message", &optional_string),
        ])
    );
    let resource = format!(
        "{}.passthrough()",
        zod_object(&[
            ("kind", "z.literal('resource')"),
            ("resource", zod_string()),
            ("role", &Role::zod_schema()),
        ])
    );
    let group = format!(
        "{}.passthrough()",
        zod_object(&[("kind", "z.literal('group')"), ("group", zod_string()),])
    );
    let offer = format!("z.union([{resource}, {group}]).nullable()");
    let link = format!(
        "{}.passthrough()",
        zod_object(&[
            ("target", &zod_enum(&["app", "web"])),
            ("url", zod_string()),
        ])
    );
    let expiry = format!(
        "{}.int().nonnegative().max(Number.MAX_SAFE_INTEGER)",
        zod_number()
    );
    format!(
        "{}.passthrough()",
        zod_object(&[
            ("kind", &format!("{}.min(1)", zod_string())),
            ("app", &format!("{}.min(1)", zod_string())),
            ("from", &PeerKey::zod_schema()),
            ("to", &zod_array(&PeerKey::zod_schema())),
            ("summary", &summary),
            ("offer", &offer),
            ("open", &zod_array(&link)),
            (
                "actions",
                &zod_array(&zod_enum(&["accept", "decline", "dismiss", "open"]))
            ),
            ("expires_at", &expiry),
        ])
    )
}

impl ZodSchema for InboxItemBody {
    fn zod_schema() -> String {
        format!(
            "{}.extend({{ state: {} }})",
            shared_fields(),
            zod_enum(&["new", "seen", "accepted", "declined", "dismissed"])
        )
    }
}

impl ZodSchema for InboxItemDelivery {
    fn zod_schema() -> String {
        format!(
            "{}.extend({{ source_item_id: {}.min(1), ext: {}, extra: {} }})",
            shared_fields(),
            zod_string(),
            Ext::zod_schema(),
            Extra::zod_schema()
        )
    }
}

pub fn register_types(generator: &mut ZodGenerator) {
    generator.add_schema::<AppRelay>("AppRelay");
    generator.add_schema::<InboxItemBody>("InboxItemBody");
    generator.add_schema::<InboxItem>("InboxItem");
    generator.add_schema::<InboxItemDelivery>("InboxItemDelivery");
}
