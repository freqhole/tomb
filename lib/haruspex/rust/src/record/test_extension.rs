use serde_json::Value;

use super::{Ext, ExtRegistry, ExtRegistryError, ExtSpec, RecordLimits};

pub(crate) const TEST_EXTENSION: ExtSpec = ExtSpec {
    namespace: "test-extension",
    owner: "test-owner",
    version: 1,
    carriage_kinds: &[
        "test.record",
        "social.pending_request",
        "social.profile_card",
    ],
    max_bytes: 32,
    validate_v1: |value: &Value| value.get("label").is_some_and(Value::is_string),
};

#[test]
fn registers_and_enforces_a_separate_extension_specification() {
    let mut registry = ExtRegistry::standard();
    registry.register(&TEST_EXTENSION).unwrap();
    assert_eq!(registry.get("test-extension").unwrap().owner, "test-owner");
    assert_eq!(
        registry.register(&TEST_EXTENSION),
        Err(ExtRegistryError::DuplicateNamespace("test-extension"))
    );

    let mut ext = Ext::new();
    ext.set("test-extension", serde_json::json!({"v": 1, "label": "ok"}));
    assert!(registry
        .validate("test.record", &ext, RecordLimits::default())
        .is_ok());
    assert_eq!(
        registry.validate("other.record", &ext, RecordLimits::default()),
        Err(ExtRegistryError::InvalidCarriage("test-extension"))
    );
    ext.set("test-extension", serde_json::json!({"v": 1, "label": 3}));
    assert_eq!(
        registry.validate("test.record", &ext, RecordLimits::default()),
        Err(ExtRegistryError::InvalidKnownVersion("test-extension"))
    );
    ext.set(
        "test-extension",
        serde_json::json!({"v": 1, "label": "x".repeat(32)}),
    );
    assert_eq!(
        registry.validate("test.record", &ext, RecordLimits::default()),
        Err(ExtRegistryError::Oversized("test-extension"))
    );
    ext.set(
        "test-extension",
        serde_json::json!({"v": 2, "future": true}),
    );
    assert!(registry
        .validate("other.record", &ext, RecordLimits::default())
        .is_ok());
}
