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
    interim: Interim,
    pub known_failures: Vec<KnownFailure>,
}

/// cases and ops for the interim ts-only dispute and rules-version semantics; AUTH-IMPL replaces them.
#[derive(Deserialize)]
struct Interim {
    cases: Vec<String>,
    ops: Vec<String>,
}

/// rule (b) shapes where unseen ops by a removed key bring a key back; pinned until the rule is replaced.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KnownFailure {
    pub shape: String,
    pub seen: Vec<String>,
    pub unseen: Vec<String>,
    pub never_active: Vec<String>,
    pub reproduces_in: Vec<String>,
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
pub(crate) struct Expected {
    #[serde(default)]
    pub identity: String,
    #[serde(default)]
    pub devices: Vec<String>,
    #[serde(default)]
    pub heads: Vec<String>,
    #[serde(default)]
    rejected: Vec<(String, Value)>,
}

impl Fixture {
    pub fn load() -> Self {
        serde_json::from_str(include_str!("../../../fixtures/devices/ops.json")).unwrap()
    }

    /// whether a case or op belongs to the interim semantics the rust replay does not implement.
    pub fn interim(&self, name: &str) -> bool {
        self.interim
            .cases
            .iter()
            .chain(&self.interim.ops)
            .any(|interim| interim == name)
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
        let vector = &self.ops[name];
        let mut statement = vector.statement.clone();
        self.expand_keys(&mut statement, &["identity", "by", "key"]);
        for dep in statement["deps"].as_array_mut().unwrap() {
            *dep = self.id(dep.as_str().unwrap()).into();
        }
        let signature = |value: &str| Signature {
            suite: "ed25519-v1".into(),
            value: value.into(),
        };
        DeviceOp {
            id: vector.id.clone(),
            statement: serde_json::from_value(statement).unwrap(),
            signature: signature(&vector.signature),
            accepted: vector.accepted.as_deref().map(signature),
        }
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
