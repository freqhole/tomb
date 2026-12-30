use std::collections::BTreeMap;

use serde::Deserialize;
use serde_json::Value;

use crate::devices::{
    DeviceEntry, DeviceOp, DeviceOpStore, IdentityRef, OpRejection, RejectedDeviceOp,
};
use crate::error::StoreError;
use crate::identity::{Ed25519Signer, Signature};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Fixture {
    pub keys: BTreeMap<String, KeyVector>,
    pub ops: BTreeMap<String, OpVector>,
    variants: BTreeMap<String, Variant>,
    entries: BTreeMap<String, Value>,
    pub cases: Vec<Case>,
    pub batches: Vec<Batch>,
}

#[derive(Deserialize)]
pub(crate) struct Batch {
    pub name: String,
    pub ops: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KeyVector {
    seed_byte: u8,
    key: IdentityRef,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpVector {
    statement: Value,
    pub bytes_hex: String,
    id: String,
    signature: String,
    accepted: Option<String>,
}

#[derive(Deserialize)]
struct Variant {
    op: String,
    signature: Option<Signature>,
    accepted: Option<Signature>,
}

#[derive(Deserialize)]
pub(crate) struct Case {
    pub name: String,
    pub ops: Vec<String>,
    pub expected: Expected,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Expected {
    #[serde(default)]
    pub identity: String,
    #[serde(default)]
    pub devices: Vec<String>,
    #[serde(default)]
    pub heads: Vec<String>,
    #[serde(default)]
    pub degraded: Vec<String>,
    pub rules_too_new: Option<u16>,
    #[serde(default)]
    rejected: Vec<(String, Value)>,
}

impl Fixture {
    /// the shared vectors plus `rename.json`, kept apart until every reader replays renames.
    pub fn load() -> Self {
        #[derive(Deserialize)]
        struct Extension {
            ops: BTreeMap<String, OpVector>,
            variants: BTreeMap<String, Variant>,
            entries: BTreeMap<String, Value>,
            cases: Vec<Case>,
        }
        let mut fixture: Self =
            serde_json::from_str(include_str!("../../../fixtures/devices/ops.json")).unwrap();
        let rename: Extension =
            serde_json::from_str(include_str!("../../../fixtures/devices/rename.json")).unwrap();
        fixture.ops.extend(rename.ops);
        fixture.variants.extend(rename.variants);
        fixture.entries.extend(rename.entries);
        fixture.cases.extend(rename.cases);
        fixture
    }

    pub fn peer(&self, name: &str) -> &IdentityRef {
        &self.keys[name].key
    }

    pub fn signer(&self, name: &str) -> Ed25519Signer {
        Ed25519Signer::from_seed(&[self.keys[name].seed_byte; 32])
    }

    pub fn id(&self, name: &str) -> &str {
        &self.ops[name].id
    }

    pub fn op(&self, name: &str) -> DeviceOp {
        if let Some(variant) = self.variants.get(name) {
            let mut op = self.op(&variant.op);
            if let Some(signature) = &variant.signature {
                op.signature = signature.clone();
            }
            if let Some(accepted) = &variant.accepted {
                op.accepted = Some(accepted.clone());
            }
            return op;
        }
        serde_json::from_value(self.op_value(name)).unwrap()
    }

    /// the wire form of a signed vector, before any type decodes it.
    pub fn op_value(&self, name: &str) -> Value {
        let vector = &self.ops[name];
        let mut statement = vector.statement.clone();
        self.expand_keys(&mut statement, &["identity", "by", "key"]);
        for dep in statement["deps"].as_array_mut().unwrap() {
            *dep = self.id(dep.as_str().unwrap()).into();
        }
        let signature = |value: &str| serde_json::json!({"suite": "ed25519-v1", "value": value});
        let mut op = serde_json::json!({
            "id": vector.id,
            "statement": statement,
            "signature": signature(&vector.signature),
        });
        if let Some(accepted) = &vector.accepted {
            op["accepted"] = signature(accepted);
        }
        op
    }

    fn expand_keys(&self, object: &mut Value, fields: &[&str]) {
        for &field in fields {
            if let Some(name) = object[field].as_str() {
                object[field] = serde_json::to_value(self.peer(name)).unwrap();
            }
        }
    }

    pub fn entry(&self, name: &str) -> DeviceEntry {
        let mut entry = self.entries[name].clone();
        self.expand_keys(&mut entry, &["key", "addedBy", "removedBy"]);
        entry["conflict"] = (entry["status"] == "suspended").into();
        serde_json::from_value(entry).unwrap()
    }

    pub fn rejected(&self, expected: &Expected) -> Vec<RejectedDeviceOp> {
        expected
            .rejected
            .iter()
            .map(|(name, reason)| RejectedDeviceOp {
                id: self.id(name).into(),
                reason: serde_json::from_value::<OpRejection>(reason.clone()).unwrap(),
            })
            .collect()
    }
}

#[derive(Deserialize)]
struct StoreFixture {
    steps: Vec<Step>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Step {
    Put {
        put: String,
        ops: Vec<String>,
        #[serde(default)]
        reject: bool,
    },
    List {
        list: String,
        expect: Vec<String>,
    },
    Identities {
        identities: Vec<String>,
    },
}

pub(crate) async fn run(store: &dyn DeviceOpStore) {
    let fixture = Fixture::load();
    let store_fixture: StoreFixture =
        serde_json::from_str(include_str!("../../../fixtures/devices/store.json")).unwrap();
    for (index, step) in store_fixture.steps.iter().enumerate() {
        let message = format!("step {index}");
        match step {
            Step::Put { put, ops, reject } => {
                let batch: Vec<_> = ops.iter().map(|name| fixture.op(name)).collect();
                let result = store.put(fixture.peer(put), &batch).await;
                if *reject {
                    assert!(
                        matches!(result, Err(StoreError::Conflict(_))),
                        "{message}: {result:?}"
                    );
                } else {
                    result.expect(&message);
                }
            }
            Step::List { list, expect } => assert_eq!(
                store.list(fixture.peer(list)).await.unwrap(),
                expect
                    .iter()
                    .map(|name| fixture.op(name))
                    .collect::<Vec<_>>(),
                "{message}",
            ),
            Step::Identities { identities } => assert_eq!(
                store.identities().await.unwrap(),
                identities
                    .iter()
                    .map(|name| fixture.peer(name).clone())
                    .collect::<Vec<_>>(),
                "{message}",
            ),
        }
    }
}
