//! bridge response types for notifications.

use serde::Serialize;
use zod_gen::ZodGenerator;
use zod_gen_derive::ZodSchema;

use crate::inbox::read_model::{
    InboxActionResult, InboxCounts, InboxEntry, InboxPage, Notification, PeerEvent,
};

/// the one-shot `inbox_dismiss_all` handle.
#[derive(Serialize, ZodSchema)]
pub(crate) struct BridgeUndoToken {
    token: String,
    #[serde(rename = "undoMs")]
    undo_ms: i64,
}

impl BridgeUndoToken {
    pub(crate) fn new(token: String, undo_ms: i64) -> Self {
        Self { token, undo_ms }
    }
}

pub(crate) fn register_types(generator: &mut ZodGenerator) {
    generator.add_schema::<InboxEntry>("InboxEntry");
    generator.add_schema::<Notification>("Notification");
    generator.add_schema::<InboxActionResult>("InboxActionResult");
    generator.add_schema::<BridgeUndoToken>("BridgeUndoToken");
    generator.add_schema::<InboxPage>("InboxPage");
    generator.add_schema::<InboxCounts>("InboxCounts");
    generator.add_schema::<PeerEvent>("PeerEvent");
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn undo_tokens_keep_their_bridge_shape() {
        let value = serde_json::to_value(BridgeUndoToken::new("t".into(), 5000)).unwrap();
        assert_eq!(value, json!({ "token": "t", "undoMs": 5000 }));
    }
}
