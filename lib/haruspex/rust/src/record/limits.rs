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
        let Ok(json) = super::canonical_json(&value) else {
            return false;
        };
        json.len() <= self.max_bytes && json_depth(&value) <= self.max_depth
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::record::{Ext, Extra};
    use serde_json::Value;

    #[test]
    fn shared_limit_parity_vectors() {
        let cases: Vec<Value> =
            serde_json::from_str(include_str!("../../fixtures/record/limit-parity.json")).unwrap();
        for case in cases {
            let value = case["value"].clone();
            let canonical = case["canonical"].as_str().unwrap();
            let bytes = canonical.len();
            let depth = case["depth"].as_u64().unwrap() as usize;
            let exact = RecordLimits::new(bytes, depth);
            assert_eq!(super::super::canonical_json(&value).unwrap(), canonical);
            assert!(exact.contains(&value), "{}", case["name"]);
            assert!(!RecordLimits::new(bytes - 1, depth).contains(&value));
            assert!(!RecordLimits::new(bytes, depth - 1).contains(&value));
            assert!(!Ext::from_value_with_limits(value.clone(), exact).was_dropped());
            assert!(!Extra::from_value_with_limits(value.clone(), exact).was_dropped());
            assert!(Ext::from_value_with_limits(
                value.clone(),
                RecordLimits::new(bytes - 1, depth)
            )
            .was_dropped());
            assert!(
                Extra::from_value_with_limits(value, RecordLimits::new(bytes, depth - 1))
                    .was_dropped()
            );
        }
    }
}
