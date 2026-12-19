use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub struct RecordLimits {
    pub max_bytes: usize,
    pub max_depth: usize,
}

impl RecordLimits {
    pub const DEFAULT: Self = Self {
        max_bytes: 65_536,
        max_depth: 8,
    };

    pub const fn new(max_bytes: usize, max_depth: usize) -> Self {
        Self {
            max_bytes,
            max_depth,
        }
    }

    pub fn contains<T: Serialize>(&self, value: &T) -> bool {
        let Ok(value) = serde_json::to_value(value) else {
            return false;
        };
        let Ok(bytes) = serde_json::to_vec(&value) else {
            return false;
        };
        bytes.len() <= self.max_bytes && json_depth(&value) <= self.max_depth
    }
}

impl Default for RecordLimits {
    fn default() -> Self {
        Self::DEFAULT
    }
}

fn json_depth(value: &serde_json::Value) -> usize {
    match value {
        serde_json::Value::Array(items) => {
            1 + items.iter().map(json_depth).max().unwrap_or_default()
        }
        serde_json::Value::Object(items) => {
            1 + items.values().map(json_depth).max().unwrap_or_default()
        }
        _ => 0,
    }
}
