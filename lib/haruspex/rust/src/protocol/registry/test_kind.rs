use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::super::{KindEntry, RegisteredKind};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(super) struct Probe {
    #[serde(default = "version")]
    pub v: u8,
    pub text: String,
}

fn version() -> u8 {
    1
}

impl RegisteredKind for Probe {
    fn message_type(&self) -> &str {
        "registry-probe"
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}

pub(super) type Dynamic = Box<dyn RegisteredKind>;

fn decode(value: Value) -> Result<Dynamic, serde_json::Error> {
    let message: Probe = serde_json::from_value(value)?;
    Ok(Box::new(message))
}

fn encode(message: &Dynamic) -> Result<Value, serde_json::Error> {
    let message = message.as_any().downcast_ref::<Probe>().ok_or_else(|| {
        <serde_json::Error as serde::ser::Error>::custom("expected registry-probe")
    })?;
    Ok(json!({"type": "registry-probe", "v": message.v, "text": message.text}))
}

pub(super) const ENTRY: KindEntry<Dynamic> =
    KindEntry::new("registry-probe", true, 1, decode, encode);
