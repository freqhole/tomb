use std::collections::BTreeMap;

use serde_json::Value;

use super::{Ext, RecordLimits};

#[derive(Debug, Clone)]
#[non_exhaustive]
pub struct ExtSpec {
    pub namespace: &'static str,
    pub owner: &'static str,
    pub version: u32,
    pub carriage_kinds: &'static [&'static str],
    pub max_bytes: usize,
    pub validate_v1: fn(&Value) -> bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExtRegistryError {
    DuplicateNamespace(&'static str),
    InvalidNamespace(&'static str),
    InvalidVersion(&'static str),
    InvalidCarriage(&'static str),
    Oversized(&'static str),
    InvalidKnownVersion(&'static str),
}

#[derive(Debug, Clone, Default)]
pub struct ExtRegistry {
    specs: BTreeMap<&'static str, &'static ExtSpec>,
}

impl ExtRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn standard() -> Self {
        let mut registry = Self::new();
        registry
            .register(&super::presentation::PRESENTATION_SPEC)
            .expect("built-in extension namespaces are unique and valid");
        registry
    }

    pub fn register(&mut self, spec: &'static ExtSpec) -> Result<(), ExtRegistryError> {
        if spec.namespace.is_empty() || spec.owner.is_empty() {
            return Err(ExtRegistryError::InvalidNamespace(spec.namespace));
        }
        if spec.version == 0 {
            return Err(ExtRegistryError::InvalidVersion(spec.namespace));
        }
        if spec.carriage_kinds.is_empty() || spec.carriage_kinds.iter().any(|kind| kind.is_empty())
        {
            return Err(ExtRegistryError::InvalidCarriage(spec.namespace));
        }
        if self.specs.contains_key(spec.namespace) {
            return Err(ExtRegistryError::DuplicateNamespace(spec.namespace));
        }
        self.specs.insert(spec.namespace, spec);
        Ok(())
    }

    pub fn get(&self, namespace: &str) -> Option<&'static ExtSpec> {
        self.specs.get(namespace).copied()
    }

    pub fn namespaces(&self) -> impl Iterator<Item = &'static str> + '_ {
        self.specs.keys().copied()
    }

    pub fn validate(
        &self,
        kind: &str,
        ext: &Ext,
        limits: RecordLimits,
    ) -> Result<(), ExtRegistryError> {
        for (namespace, value) in ext.namespaces() {
            let Some(spec) = self.get(namespace) else {
                continue;
            };
            let version = value
                .get("v")
                .and_then(Value::as_u64)
                .filter(|value| *value <= 9_007_199_254_740_991);
            if let Some(version) = version {
                if version > u64::from(spec.version) {
                    continue;
                }
                if version != u64::from(spec.version) {
                    return Err(ExtRegistryError::InvalidKnownVersion(spec.namespace));
                }
            } else {
                return Err(ExtRegistryError::InvalidKnownVersion(spec.namespace));
            }
            if !spec.carriage_kinds.contains(&kind) {
                return Err(ExtRegistryError::InvalidCarriage(spec.namespace));
            }
            if !limits.contains(value) || !value_within_bytes(value, spec.max_bytes) {
                return Err(ExtRegistryError::Oversized(spec.namespace));
            }
            if !(spec.validate_v1)(value) {
                return Err(ExtRegistryError::InvalidKnownVersion(spec.namespace));
            }
        }
        Ok(())
    }
}

fn value_within_bytes(value: &Value, max_bytes: usize) -> bool {
    super::canonical_json(value)
        .map(|json| json.len() <= max_bytes)
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn standard_registry_registers_one_file_presentation_spec() {
        let registry = ExtRegistry::standard();
        assert_eq!(
            registry.namespaces().collect::<Vec<_>>(),
            vec!["presentation"]
        );
        assert_eq!(registry.get("presentation").unwrap().owner, "haruspex");
    }

    #[test]
    fn unknown_and_higher_version_namespaces_are_preserved() {
        let registry = ExtRegistry::standard();
        let mut ext = Ext::new();
        ext.set("future-owner", serde_json::json!({"v": 1, "x": true}));
        ext.set(
            "loam",
            serde_json::json!({"v": 1, "opaque": {"keep": true}}),
        );
        ext.set("presentation", serde_json::json!({"v": 2, "future": true}));
        assert!(registry
            .validate("social.pending_request", &ext, RecordLimits::default())
            .is_ok());
        assert!(ext.get_raw("future-owner").is_some());
        assert_eq!(
            ext.get_raw("loam"),
            Some(&serde_json::json!({"v": 1, "opaque": {"keep": true}}))
        );
        assert_eq!(ext.get_raw("presentation").unwrap()["v"], 2);
    }

    #[test]
    fn shared_future_version_parity_vectors() {
        let cases: Vec<Value> =
            serde_json::from_str(include_str!("../../fixtures/record/registry-parity.json"))
                .unwrap();
        let registry = ExtRegistry::standard();
        for case in cases {
            let mut ext = Ext::new();
            ext.set("presentation", case["value"].clone());
            let valid = registry
                .validate("other.kind", &ext, RecordLimits::default())
                .is_ok();
            assert_eq!(valid, case["valid"].as_bool().unwrap(), "{}", case["name"]);
            assert_eq!(ext.get_raw("presentation"), Some(&case["value"]));
        }
    }

    #[test]
    fn known_extension_size_uses_canonical_json_bytes() {
        static SPEC: ExtSpec = ExtSpec {
            namespace: "number-test",
            owner: "tests",
            version: 1,
            carriage_kinds: &["test.record"],
            max_bytes: 17,
            validate_v1: |_| true,
        };
        let mut registry = ExtRegistry::new();
        registry.register(&SPEC).unwrap();
        let mut ext = Ext::new();
        ext.set(
            "number-test",
            serde_json::from_str(r#"{"v":1,"value":1.0}"#).unwrap(),
        );
        assert!(registry
            .validate("test.record", &ext, RecordLimits::new(17, 8))
            .is_ok());
        assert!(registry
            .validate("test.record", &ext, RecordLimits::new(16, 8))
            .is_err());
    }
}
