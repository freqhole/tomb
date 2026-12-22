use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::super::{KindEntry, RegisteredKind};

#[derive(Debug, Serialize, Deserialize)]
pub(super) struct Other {
    pub v: u8,
    pub count: u32,
}

impl RegisteredKind for Other {
    fn message_type(&self) -> &str {
        "registry-other"
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}

fn decode(value: Value) -> Result<Box<dyn RegisteredKind>, serde_json::Error> {
    Ok(Box::new(serde_json::from_value::<Other>(value)?))
}

fn encode(message: &dyn RegisteredKind) -> Result<Value, serde_json::Error> {
    let message = message.as_any().downcast_ref::<Other>().ok_or_else(|| {
        <serde_json::Error as serde::ser::Error>::custom("expected registry-other")
    })?;
    Ok(json!({"type": "registry-other", "v": message.v, "count": message.count}))
}

pub(super) const ENTRY: KindEntry<Box<dyn RegisteredKind>> =
    KindEntry::new("registry-other", false, 1, decode, |message| {
        encode(message.as_ref())
    });
