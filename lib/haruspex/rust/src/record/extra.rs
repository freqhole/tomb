use std::collections::BTreeMap;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;

pub const MAX_EXTRA_BYTES: usize = 65_536;
pub const MAX_EXTRA_DEPTH: usize = 8;

#[derive(Debug, Clone, Default)]
pub struct Extra {
    values: BTreeMap<String, Value>,
    dropped: bool,
}

impl Extra {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_empty(&self) -> bool {
        self.values.is_empty()
    }

    pub fn get(&self, key: &str) -> Option<&Value> {
        self.values.get(key)
    }

    pub fn insert(&mut self, key: impl Into<String>, value: Value) -> Option<Value> {
        self.values.insert(key.into(), value)
    }

    pub fn iter(&self) -> impl Iterator<Item = (&String, &Value)> {
        self.values.iter()
    }

    pub fn was_dropped(&self) -> bool {
        self.dropped
    }
}

impl PartialEq for Extra {
    fn eq(&self, other: &Self) -> bool {
        self.values == other.values
    }
}

impl Serialize for Extra {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        self.values.serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for Extra {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let values = BTreeMap::<String, Value>::deserialize(deserializer)?;
        Ok(bounded_map(values, "extra").into())
    }
}

#[derive(Debug, Clone, Default)]
pub struct Ext {
    values: BTreeMap<String, Value>,
    dropped: bool,
}

impl Ext {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn namespaces(&self) -> impl Iterator<Item = (&String, &Value)> {
        self.values.iter()
    }

    pub fn get_raw(&self, namespace: &str) -> Option<&Value> {
        self.values.get(namespace)
    }

    pub fn get<T: DeserializeOwned>(&self, namespace: &str) -> Option<T> {
        serde_json::from_value(self.values.get(namespace)?.clone()).ok()
    }

    pub fn set(&mut self, namespace: impl Into<String>, value: Value) {
        self.values.insert(namespace.into(), value);
    }

    pub fn set_typed<T: Serialize>(
        &mut self,
        namespace: impl Into<String>,
        value: &T,
    ) -> Result<(), serde_json::Error> {
        self.set(namespace, serde_json::to_value(value)?);
        Ok(())
    }

    pub fn remove(&mut self, namespace: &str) -> Option<Value> {
        self.values.remove(namespace)
    }

    pub fn was_dropped(&self) -> bool {
        self.dropped
    }

    pub(crate) fn is_valid(&self) -> bool {
        !self.dropped && within_bounds(&self.values)
    }
}

impl PartialEq for Ext {
    fn eq(&self, other: &Self) -> bool {
        self.values == other.values
    }
}

impl Serialize for Ext {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        self.values.serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for Ext {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        match Value::deserialize(deserializer)? {
            Value::Object(object) => Ok(bounded_map(object.into_iter().collect(), "ext").into()),
            _ => {
                tracing::warn!(bag = "ext", "discarded non-object extension bag");
                Ok(Self {
                    values: BTreeMap::new(),
                    dropped: true,
                })
            }
        }
    }
}

fn bounded_map(values: BTreeMap<String, Value>, bag: &'static str) -> impl_bag::Bag {
    if within_bounds(&values) {
        impl_bag::Bag {
            values,
            dropped: false,
        }
    } else {
        tracing::warn!(bag, "discarded over-limit record data");
        impl_bag::Bag {
            values: BTreeMap::new(),
            dropped: true,
        }
    }
}

fn within_bounds(values: &BTreeMap<String, Value>) -> bool {
    let mut pending: Vec<_> = values.values().map(|value| (value, 1)).collect();
    while let Some((value, parent_depth)) = pending.pop() {
        match value {
            Value::Array(children) => {
                let depth = parent_depth + 1;
                if depth > MAX_EXTRA_DEPTH {
                    return false;
                }
                pending.extend(children.iter().map(|child| (child, depth)));
            }
            Value::Object(children) => {
                let depth = parent_depth + 1;
                if depth > MAX_EXTRA_DEPTH {
                    return false;
                }
                pending.extend(children.values().map(|child| (child, depth)));
            }
            _ => {}
        }
    }
    serde_json::to_vec(values)
        .map(|bytes| bytes.len() <= MAX_EXTRA_BYTES)
        .unwrap_or(false)
}

mod impl_bag {
    use std::collections::BTreeMap;

    use serde_json::Value;

    pub(super) struct Bag {
        pub values: BTreeMap<String, Value>,
        pub dropped: bool,
    }
}

impl From<impl_bag::Bag> for Extra {
    fn from(bag: impl_bag::Bag) -> Self {
        Self {
            values: bag.values,
            dropped: bag.dropped,
        }
    }
}

impl From<impl_bag::Bag> for Ext {
    fn from(bag: impl_bag::Bag) -> Self {
        Self {
            values: bag.values,
            dropped: bag.dropped,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn padded_bag(padding: usize) -> String {
        format!(r#"{{"pad":"{}"}}"#, "x".repeat(padding))
    }

    fn nested_arrays(count: usize) -> Value {
        let mut value = Value::String("x".into());
        for _ in 0..count {
            value = Value::Array(vec![value]);
        }
        value
    }

    #[test]
    fn extra_accepts_exact_byte_and_depth_bounds_then_drops_whole_bag() {
        let kept: Extra = serde_json::from_str(&padded_bag(MAX_EXTRA_BYTES - 10)).unwrap();
        let dropped: Extra = serde_json::from_str(&padded_bag(MAX_EXTRA_BYTES - 9)).unwrap();
        assert!(!kept.was_dropped());
        assert!(dropped.was_dropped());
        assert!(dropped.is_empty());

        let mut within = serde_json::Map::new();
        within.insert("deep".into(), nested_arrays(MAX_EXTRA_DEPTH - 1));
        let kept: Extra = serde_json::from_value(Value::Object(within)).unwrap();
        let mut beyond = serde_json::Map::new();
        beyond.insert("deep".into(), nested_arrays(MAX_EXTRA_DEPTH));
        let dropped: Extra = serde_json::from_value(Value::Object(beyond)).unwrap();
        assert!(!kept.was_dropped());
        assert!(dropped.was_dropped());
    }

    #[test]
    fn ext_accepts_exact_byte_and_depth_bounds_then_drops_whole_bag() {
        let kept: Ext = serde_json::from_str(&padded_bag(MAX_EXTRA_BYTES - 10)).unwrap();
        let dropped: Ext = serde_json::from_str(&padded_bag(MAX_EXTRA_BYTES - 9)).unwrap();
        assert!(!kept.was_dropped());
        assert!(dropped.was_dropped());
        assert!(dropped.namespaces().next().is_none());

        let within = serde_json::to_value(nested_arrays(MAX_EXTRA_DEPTH - 1)).unwrap();
        let beyond = serde_json::to_value(nested_arrays(MAX_EXTRA_DEPTH)).unwrap();
        let mut kept_map = serde_json::Map::new();
        kept_map.insert("deep".into(), within);
        assert!(!serde_json::from_value::<Ext>(Value::Object(kept_map))
            .unwrap()
            .was_dropped());
        let mut dropped_map = serde_json::Map::new();
        dropped_map.insert("deep".into(), beyond);
        assert!(serde_json::from_value::<Ext>(Value::Object(dropped_map))
            .unwrap()
            .was_dropped());
    }

    #[test]
    fn ext_typed_access_is_optional_and_non_objects_are_dropped() {
        let mut ext = Ext::new();
        ext.set("not-a-number", Value::String("no".into()));
        assert_eq!(ext.get::<u32>("missing"), None);
        assert_eq!(ext.get::<u32>("not-a-number"), None);
        assert!(serde_json::from_str::<Ext>("[]").unwrap().was_dropped());
    }

    #[test]
    fn ext_round_trips_nested_values_and_retained_bags_are_not_dropped() {
        let original: Ext = serde_json::from_str(r#"{"skein":{"v":1,"items":[1,2]}}"#).unwrap();
        let encoded = serde_json::to_string(&original).unwrap();
        let decoded: Ext = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded.get_raw("skein"), original.get_raw("skein"));
        assert!(!decoded.was_dropped());
    }
}
