use std::collections::{BTreeMap, HashMap, HashSet};

use serde::Deserialize;
use serde_json::json;

use super::*;
use crate::identity::{Ed25519Signer, PeerKey};
use crate::social::UnixMillis;

#[derive(Deserialize)]
struct Recipe {
    kind: DeviceOpKind,
    key: String,
    by: String,
    deps: Vec<String>,
    at: i64,
    id: String,
    accepted: Option<bool>,
    rules: Option<u16>,
}

#[derive(Deserialize, Debug, PartialEq)]
struct Expected {
    devices: BTreeMap<String, String>,
    backup: BTreeMap<String, String>,
    retired: bool,
    rejected: BTreeMap<String, String>,
    degraded: Vec<String>,
}

#[derive(Deserialize)]
struct Case {
    name: String,
    ops: Vec<String>,
    expected: Expected,
}

#[derive(Deserialize)]
struct Fixture {
    keys: BTreeMap<String, u8>,
    ops: BTreeMap<String, Recipe>,
    cases: Vec<Case>,
}

struct Loaded {
    fixture: Fixture,
    ops: HashMap<String, DeviceOp>,
    key_names: HashMap<PeerKey, String>,
    op_names: HashMap<String, String>,
}

fn signer(fixture: &Fixture, name: &str) -> Ed25519Signer {
    Ed25519Signer::from_seed(&[fixture.keys[name]; 32])
}

fn load() -> Loaded {
    let fixture: Fixture =
        serde_json::from_str(include_str!("../../fixtures/devices/backup.json")).unwrap();
    let identity = signer(&fixture, "a").key().clone();
    let mut ops = HashMap::new();
    for (name, recipe) in &fixture.ops {
        let mut deps: Vec<_> = recipe
            .deps
            .iter()
            .map(|dep| fixture.ops[dep].id.clone())
            .collect();
        deps.sort();
        let mut value = json!({
            "identity": identity,
            "kind": recipe.kind,
            "key": signer(&fixture, &recipe.key).key(),
            "by": signer(&fixture, &recipe.by).key(),
            "deps": deps,
            "at": recipe.at,
        });
        if let Some(rules) = recipe.rules {
            value["rules"] = rules.into();
        }
        let statement: DeviceOpStatement = serde_json::from_value(value).unwrap();
        let bytes = device_op_statement_bytes(&statement).unwrap();
        let accepted = (recipe.kind.accepts() && recipe.accepted != Some(false))
            .then(|| signer(&fixture, &recipe.key).sign(&bytes));
        let op = DeviceOp {
            id: device_op_id(&bytes),
            signature: signer(&fixture, &recipe.by).sign(&bytes),
            statement,
            accepted,
        };
        assert_eq!(op.id, recipe.id, "{name}");
        ops.insert(name.clone(), op);
    }
    let key_names = fixture
        .keys
        .keys()
        .map(|name| (signer(&fixture, name).key().clone(), name.clone()))
        .collect();
    let op_names = fixture
        .ops
        .iter()
        .map(|(name, recipe)| (recipe.id.clone(), name.clone()))
        .collect();
    Loaded {
        fixture,
        ops,
        key_names,
        op_names,
    }
}

impl Loaded {
    fn summarize(&self, set: &DeviceSet, skip: &HashSet<String>) -> Expected {
        let key = |key: &PeerKey| self.key_names[key].clone();
        let mut degraded: Vec<_> = set
            .degraded
            .iter()
            .map(|id| self.op_names[id].clone())
            .collect();
        degraded.sort();
        Expected {
            devices: set
                .devices
                .iter()
                .map(|entry| {
                    let status = wire(&entry.status);
                    let value = match &entry.reason {
                        Some(reason) => format!("{status}/{}", wire(reason)),
                        None => status,
                    };
                    (key(&entry.key), value)
                })
                .collect(),
            backup: set
                .backup
                .iter()
                .map(|entry| {
                    let value = match &entry.recovered {
                        Some(recovered) => format!("used:{}", key(recovered)),
                        None => wire(&entry.status),
                    };
                    (key(&entry.key), value)
                })
                .collect(),
            retired: set.retired,
            rejected: set
                .rejected
                .iter()
                .filter(|rejected| !skip.contains(&rejected.id))
                .map(|rejected| (self.op_names[&rejected.id].clone(), wire(&rejected.reason)))
                .collect(),
            degraded,
        }
    }

    fn expected(&self, case: &Case, skip: &HashSet<String>) -> Expected {
        let mut degraded = case.expected.degraded.clone();
        degraded.sort();
        Expected {
            devices: case.expected.devices.clone(),
            backup: case.expected.backup.clone(),
            retired: case.expected.retired,
            rejected: case
                .expected
                .rejected
                .iter()
                .filter(|(name, _)| !skip.contains(&self.fixture.ops[*name].id))
                .map(|(name, reason)| (name.clone(), reason.clone()))
                .collect(),
            degraded,
        }
    }
}

fn wire<T: serde::Serialize>(value: &T) -> String {
    serde_json::to_value(value)
        .unwrap()
        .as_str()
        .unwrap()
        .to_owned()
}

fn permutations<T: Clone>(items: &[T]) -> Vec<Vec<T>> {
    if items.len() <= 1 {
        return vec![items.to_vec()];
    }
    let mut result = Vec::new();
    for index in 0..items.len() {
        let mut rest = items.to_vec();
        let first = rest.remove(index);
        for mut tail in permutations(&rest) {
            tail.insert(0, first.clone());
            result.push(tail);
        }
    }
    result
}

fn orders<T: Clone>(items: &[T], seed: u64) -> Vec<Vec<T>> {
    if items.len() <= 5 {
        return permutations(items);
    }
    let mut state = seed;
    let mut random = |bound: usize| {
        state = state
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        ((state >> 33) % bound as u64) as usize
    };
    let mut result = vec![items.to_vec(), items.iter().rev().cloned().collect()];
    for _ in 0..60 {
        let mut shuffled = items.to_vec();
        for index in (1..shuffled.len()).rev() {
            shuffled.swap(index, random(index + 1));
        }
        result.push(shuffled);
    }
    result
}

#[test]
fn creators_reproduce_the_pinned_arm_and_recovery() {
    let loaded = load();
    let fixture = &loaded.fixture;
    let (a, k, p) = (
        signer(fixture, "a"),
        signer(fixture, "k"),
        signer(fixture, "p"),
    );
    let at = |name: &str| UnixMillis::new(fixture.ops[name].at).unwrap();
    let add = &loaded.ops["add_b"];
    let arm = create_add_backup_key(
        a.key(),
        &a,
        NewDevice::Signer(&k),
        vec![add.id.clone()],
        at("arm_k"),
    )
    .unwrap();
    assert_eq!(arm.id, fixture.ops["arm_k"].id);
    let recover = create_recover_key(
        a.key(),
        &k,
        NewDevice::Signer(&p),
        vec![arm.id.clone()],
        at("rp"),
    )
    .unwrap();
    assert_eq!(recover.id, fixture.ops["rp"].id);
    let set = derive_device_set(
        a.key(),
        &[create_genesis(&a).unwrap(), add.clone(), arm, recover],
    )
    .unwrap();
    assert_eq!(
        serde_json::to_value(&set.backup).unwrap(),
        json!([{ "key": k.key(), "status": "used", "addedBy": a.key(), "addedAt": 3, "recovered": p.key() }])
    );
}

#[test]
fn shared_backup_cases_hold_for_every_arrival_order() {
    let loaded = load();
    let identity = signer(&loaded.fixture, "a").key().clone();
    let none = HashSet::new();
    for (index, case) in loaded.fixture.cases.iter().enumerate() {
        let all: Vec<_> = case
            .ops
            .iter()
            .map(|name| loaded.ops[name].clone())
            .collect();
        for order in orders(&all, 0x5eed + index as u64) {
            let set = derive_device_set(&identity, &order).unwrap();
            assert_eq!(
                loaded.summarize(&set, &none),
                loaded.expected(case, &none),
                "{}",
                case.name
            );
            assert!(
                set.retired
                    || set
                        .devices
                        .iter()
                        .any(|entry| entry.status == DeviceStatus::Active),
                "{}",
                case.name
            );
        }
    }
}

#[test]
fn shared_backup_cases_hold_one_op_at_a_time_into_a_store() {
    let loaded = load();
    let identity = signer(&loaded.fixture, "a").key().clone();
    let limits = DeviceLimits::default();
    for (index, case) in loaded.fixture.cases.iter().enumerate() {
        let all: Vec<_> = case
            .ops
            .iter()
            .map(|name| loaded.ops[name].clone())
            .collect();
        for order in orders(&all, 0xfeed + index as u64).into_iter().take(12) {
            let mut stored = Vec::<DeviceOp>::new();
            let mut invalid = HashSet::new();
            for op in order {
                let admission =
                    admit_device_ops(&identity, &stored, std::slice::from_ref(&op), &limits)
                        .unwrap();
                invalid.extend(admission.invalid);
                for op in admission.accepted {
                    if !stored.iter().any(|known| known.id == op.id) {
                        stored.push(op);
                    }
                }
            }
            stored.sort_by(|left, right| left.id.cmp(&right.id));
            let set = derive_device_set(&identity, &stored).unwrap();
            assert_eq!(
                loaded.summarize(&set, &invalid),
                loaded.expected(case, &invalid),
                "{}",
                case.name
            );
        }
    }
}

#[derive(Deserialize)]
struct AfterRestore {
    name: String,
    held: Vec<String>,
    carried: Vec<String>,
    current: String,
    agreed: Option<bool>,
    reply: Vec<String>,
    recovery: Option<RecoveryStatus>,
}

#[test]
fn shared_after_restore_cases_reply_and_show_the_same_line() {
    #[derive(Deserialize)]
    struct Section {
        after_restore: Vec<AfterRestore>,
    }
    let loaded = load();
    let section: Section =
        serde_json::from_str(include_str!("../../fixtures/devices/backup.json")).unwrap();
    let identity = signer(&loaded.fixture, "a").key().clone();
    let ops = |names: &[String]| -> Vec<DeviceOp> {
        names.iter().map(|name| loaded.ops[name].clone()).collect()
    };
    for case in section.after_restore {
        let carried = ops(&case.carried);
        let reply = refusal_reply(&identity, &ops(&case.held), &carried);
        let names: Vec<_> = reply
            .iter()
            .map(|op| loaded.op_names[&op.id].clone())
            .collect();
        assert_eq!(names, case.reply, "{}", case.name);
        let mut restored = carried;
        restored.extend(reply);
        let set = derive_device_set(&identity, &restored).unwrap();
        let current = signer(&loaded.fixture, &case.current).key().clone();
        assert_eq!(
            recovery_status(&set, &restored, &current, case.agreed),
            case.recovery,
            "{}",
            case.name
        );
    }
}
