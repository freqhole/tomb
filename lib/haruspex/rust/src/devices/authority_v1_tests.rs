use serde::Deserialize;

use super::*;
use crate::identity::Ed25519Signer;
use crate::social::UnixMillis;

#[derive(Deserialize)]
struct AbstractOp {
    index: usize,
    #[serde(deserialize_with = "kind")]
    kind: DeviceOpKind,
    by: usize,
    key: usize,
    deps: Vec<usize>,
    rules: Option<u16>,
}

fn kind<'de, D: serde::Deserializer<'de>>(d: D) -> Result<DeviceOpKind, D::Error> {
    Ok(match &*String::deserialize(d)? {
        "genesis" => DeviceOpKind::Genesis,
        "add" => DeviceOpKind::AddKey,
        "remove" => DeviceOpKind::RemoveKey,
        "restore" => DeviceOpKind::RestoreKey,
        _ => return Err(serde::de::Error::custom("unknown abstract device op kind")),
    })
}

#[derive(Deserialize)]
struct Case {
    name: String,
    ops: Vec<AbstractOp>,
    expected: Expected,
    p5: Option<Containment>,
    p6: Option<Vec<String>>,
}

#[derive(Deserialize)]
struct Containment {
    stolen: usize,
    known: Vec<usize>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Expected {
    Frozen {
        frozen: bool,
    },
    Derived {
        statuses: Vec<String>,
        heads: Vec<usize>,
        degraded: Vec<usize>,
        rejected: Vec<(usize, OpRejection)>,
    },
}

fn signed_history(steps: &[AbstractOp], signers: &[Ed25519Signer; 4], salt: i64) -> Vec<DeviceOp> {
    let mut ops = Vec::<DeviceOp>::new();
    for op in steps {
        let statement = DeviceOpStatement {
            identity: signers[if op.kind == DeviceOpKind::Genesis {
                op.key
            } else {
                0
            }]
            .key()
            .clone(),
            kind: op.kind,
            key: signers[op.key].key().clone(),
            by: signers[op.by].key().clone(),
            deps: op.deps.iter().map(|&i| ops[i].id.clone()).collect(),
            at: UnixMillis::new(salt + op.index as i64).unwrap(),
            label: None,
            rules: op.rules,
            unknown_kind: None,
            extensions: Default::default(),
        };
        let bytes = device_op_statement_bytes(&statement).unwrap();
        ops.push(DeviceOp {
            id: device_op_id(&bytes),
            signature: signers[op.by].sign(&bytes),
            accepted: (op.kind == DeviceOpKind::AddKey).then(|| signers[op.key].sign(&bytes)),
            statement,
        });
    }
    ops
}

const ORACLE_SHARDS: usize = 8;

fn shared_authority_v1_oracle_and_id_independence(shard: usize) {
    let cases: Vec<Case> =
        serde_json::from_str(include_str!("../../fixtures/devices/authority-v1.json")).unwrap();
    let signers = std::array::from_fn(|i| Ed25519Signer::from_seed(&[i as u8 + 1; 32]));
    let root = signers[0].key();
    for (index, case) in cases.into_iter().enumerate() {
        if index % ORACLE_SHARDS != shard {
            continue;
        }
        let initial = signed_history(&case.ops, &signers, 0);
        let renamed = signed_history(&case.ops, &signers, 913);
        assert!(initial.iter().zip(&renamed).all(|(a, b)| a.id != b.id));
        let changed: Vec<_> = renamed[1..]
            .iter()
            .rev()
            .chain([&renamed[0]; 2])
            .cloned()
            .collect();
        let reversed = initial.iter().rev().cloned().collect::<Vec<_>>();
        for (input, indexes) in [
            (&initial, &initial),
            (&reversed, &initial),
            (&changed, &renamed),
        ] {
            let result = derive_device_set(root, input);
            match &case.expected {
                Expected::Frozen { frozen } => {
                    assert!(
                        *frozen && matches!(result, Err(DeviceOpError::DeviceRulesTooNew { .. })),
                        "{}",
                        case.name
                    );
                }
                Expected::Derived {
                    statuses,
                    heads,
                    degraded,
                    rejected,
                } => {
                    let set = result.unwrap_or_else(|error| panic!("{}: {error}", case.name));
                    let index = |id: &str| indexes.iter().position(|op| op.id == id).unwrap();
                    let indexes_for = |ids: &[String]| {
                        let mut indexes: Vec<_> = ids.iter().map(|id| index(id)).collect();
                        indexes.sort_unstable();
                        indexes
                    };
                    let observed: Vec<_> = signers
                        .iter()
                        .map(|signer| {
                            match set
                                .devices
                                .iter()
                                .find(|entry| &entry.key == signer.key())
                                .map(|entry| entry.status)
                            {
                                Some(DeviceStatus::Active) => "active",
                                Some(DeviceStatus::Suspended) => "suspended",
                                Some(DeviceStatus::Removed) => "removed",
                                None => "absent",
                            }
                        })
                        .collect();
                    let mut failures: Vec<_> = set
                        .rejected
                        .iter()
                        .map(|r| (index(&r.id), r.reason))
                        .collect();
                    failures.sort_unstable_by_key(|(i, _)| *i);
                    assert_eq!(&observed, statuses, "{}", case.name);
                    assert_eq!(&indexes_for(&set.heads), heads, "{}", case.name);
                    assert_eq!(&indexes_for(&set.degraded), degraded, "{}", case.name);
                    assert_eq!(&failures, rejected, "{}", case.name);
                    if let Some(premise) = &case.p5 {
                        assert!(premise.known.len() < indexes.len());
                        assert!(premise.known.iter().all(|&i| case.ops[i]
                            .deps
                            .iter()
                            .all(|dep| premise.known.contains(dep))));
                        let known: Vec<_> =
                            premise.known.iter().map(|&i| indexes[i].clone()).collect();
                        let baseline = derive_device_set(root, &known).unwrap();
                        let stolen = signers[premise.stolen].key();
                        assert!(baseline
                            .devices
                            .iter()
                            .any(|entry| &entry.key == stolen
                                && entry.status == DeviceStatus::Removed));
                        assert_ne!(observed[premise.stolen], "active");
                        assert!(set
                            .devices
                            .iter()
                            .filter(|entry| entry.status == DeviceStatus::Active)
                            .all(|entry| baseline
                                .devices
                                .iter()
                                .any(|before| before.key == entry.key
                                    && before.status == DeviceStatus::Active)));
                    }
                    if let Some(sequential) = &case.p6 {
                        assert!(set.rejected.is_empty() && set.degraded.is_empty());
                        assert_eq!(&observed, sequential, "{}", case.name);
                    }
                }
            }
        }
    }
}

macro_rules! oracle_shard {
    ($name:ident, $index:expr) => {
        #[test]
        fn $name() {
            shared_authority_v1_oracle_and_id_independence($index);
        }
    };
}

oracle_shard!(authority_v1_oracle_shard_0, 0);
oracle_shard!(authority_v1_oracle_shard_1, 1);
oracle_shard!(authority_v1_oracle_shard_2, 2);
oracle_shard!(authority_v1_oracle_shard_3, 3);
oracle_shard!(authority_v1_oracle_shard_4, 4);
oracle_shard!(authority_v1_oracle_shard_5, 5);
oracle_shard!(authority_v1_oracle_shard_6, 6);
oracle_shard!(authority_v1_oracle_shard_7, 7);
