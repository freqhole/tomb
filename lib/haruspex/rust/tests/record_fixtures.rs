use std::fs;
use std::path::PathBuf;

use haruspex::record::{canonical_json, Envelope, Ext, Extra};
use serde::Deserialize;
use serde_json::{Map, Value};

fn fixture(name: &str) -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("fixtures/record")
        .join(name);
    serde_json::from_str(
        &fs::read_to_string(&path)
            .unwrap_or_else(|error| panic!("failed to read {}: {error}", path.display())),
    )
    .unwrap_or_else(|error| panic!("invalid fixture {}: {error}", path.display()))
}

#[test]
fn canonical_vectors_match() {
    let vectors = fixture("canonical.json");
    let vectors = vectors.as_array().unwrap();
    assert!(vectors.len() >= 13);
    let required = [
        "sorted-keys",
        "nested-sort",
        "no-whitespace",
        "array-order",
        "empty-containers",
        "literals",
        "integers",
        "fractions",
        "large-exponent",
        "small-exponent",
        "exponent-boundaries",
        "string-escapes",
        "unicode-raw",
        "utf16-key-order",
    ];
    for name in required {
        let vector = vectors
            .iter()
            .find(|vector| vector["name"] == name)
            .unwrap_or_else(|| panic!("missing canonical vector {name}"));
        let input: Value = serde_json::from_str(vector["input"].as_str().unwrap()).unwrap();
        assert_eq!(
            canonical_json(&input).unwrap(),
            vector["canonical"].as_str().unwrap(),
            "vector {name}"
        );
    }
}

#[test]
fn envelope_cases_match() {
    let fixture = fixture("envelope.json");
    for case in fixture["valid"].as_array().unwrap() {
        let envelope: Envelope = serde_json::from_value(case["value"].clone())
            .unwrap_or_else(|error| panic!("valid case {}: {error}", case["name"]));
        let serialized = serde_json::to_value(envelope).unwrap();
        let mut expected = case["value"].clone();
        expected
            .as_object_mut()
            .unwrap()
            .entry("deleted_at")
            .or_insert(Value::Null);
        assert_eq!(serialized, expected, "case {}", case["name"]);
        assert!(serialized.get("deleted_at").is_some());
    }
    for case in fixture["invalid"].as_array().unwrap() {
        assert!(
            serde_json::from_value::<Envelope>(case["value"].clone()).is_err(),
            "invalid case {} should fail",
            case["name"]
        );
    }
}

#[derive(Deserialize)]
struct BoundsRecord {
    id: Value,
    rev: Value,
    updated_at: Value,
    deleted_at: Value,
    v: Value,
    node_id: Value,
    status: Value,
    direction: Value,
    alias: Value,
    group_name: Value,
    created_at: Value,
    #[serde(default)]
    ext: Ext,
    #[serde(flatten)]
    extra: Extra,
}

#[test]
fn bounds_cases_match() {
    let fixture = fixture("bounds.json");
    let base = fixture["base"].as_object().unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        let mut record = base.clone();
        let bag = match case["kind"].as_str().unwrap() {
            "bytes" => {
                let padding = case["padding"].as_u64().unwrap() as usize;
                let mut bag = Map::new();
                bag.insert("pad".into(), Value::String("x".repeat(padding)));
                Value::Object(bag)
            }
            "depth" => {
                let layers = case["layers"].as_u64().unwrap() as usize;
                let mut value = Value::String("x".into());
                for _ in 0..layers {
                    value = Value::Array(vec![value]);
                }
                let mut bag = Map::new();
                bag.insert("deep".into(), value);
                Value::Object(bag)
            }
            kind => panic!("unknown bounds kind {kind}"),
        };
        match case["target"].as_str().unwrap() {
            "extra" => {
                for (key, value) in bag.as_object().unwrap() {
                    record.insert(key.clone(), value.clone());
                }
            }
            "ext" => {
                record.insert("ext".into(), bag);
            }
            target => panic!("unknown bounds target {target}"),
        }

        let parsed: BoundsRecord = serde_json::from_value(Value::Object(record))
            .unwrap_or_else(|error| panic!("case {}: {error}", case["name"]));
        let expected = case["dropped"].as_bool().unwrap();
        match case["target"].as_str().unwrap() {
            "extra" => assert_eq!(parsed.extra.was_dropped(), expected, "{}", case["name"]),
            "ext" => assert_eq!(parsed.ext.was_dropped(), expected, "{}", case["name"]),
            _ => unreachable!(),
        }
        assert_eq!(
            parsed.extra.was_dropped(),
            case["target"] == "extra" && expected
        );
        assert_eq!(
            parsed.ext.was_dropped(),
            case["target"] == "ext" && expected
        );
        let _ = (
            parsed.id,
            parsed.rev,
            parsed.updated_at,
            parsed.deleted_at,
            parsed.v,
            parsed.node_id,
            parsed.status,
            parsed.direction,
            parsed.alias,
            parsed.group_name,
            parsed.created_at,
        );
    }
}
