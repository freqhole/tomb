use std::collections::BTreeSet;

use serde::Deserialize;

use super::*;
use crate::identity::Ed25519Signer;
use crate::social::UnixMillis;

#[derive(Deserialize)]
struct Case {
    name: String,
    limits: Option<Limits>,
    steps: Vec<Step>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Limits {
    ops_per_signer: usize,
    adds_per_signer: usize,
    ops_per_identity: usize,
    keys_per_identity: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Step {
    kind: String,
    by: usize,
    key: usize,
    #[serde(default)]
    deps: Vec<usize>,
    repeat: Option<usize>,
    #[serde(default)]
    vary_key: bool,
    again: Option<usize>,
    accepted: usize,
    refused: Option<String>,
    #[serde(default)]
    invalid: bool,
}

#[tokio::test]
async fn shared_quota_cases_in_both_stores() {
    let cases: Vec<Case> =
        serde_json::from_str(include_str!("../../fixtures/devices/quotas.json")).unwrap();
    let signers: [_; 21] = std::array::from_fn(|i| Ed25519Signer::from_seed(&[i as u8 + 1; 32]));
    let root = signers[0].key();
    for case in cases {
        let memory = MemoryDeviceOpStore::default();
        let sqlite = sqlite::SqliteDeviceOpStore::new(crate::testing::open_in_memory().await);
        let stores: [&dyn DeviceOpStore; 2] = [&memory, &sqlite];
        let limits = case
            .limits
            .map_or_else(DeviceLimits::default, |limits| DeviceLimits {
                ops_per_signer: limits.ops_per_signer,
                adds_per_signer: limits.adds_per_signer,
                ops_per_identity: limits.ops_per_identity,
                keys_per_identity: limits.keys_per_identity,
            });
        let mut built = Vec::<DeviceOp>::new();
        let mut held = BTreeSet::new();
        for step in case.steps {
            let mut batch = Vec::new();
            for i in 0..step.repeat.unwrap_or(1) {
                if let Some(again) = step.again {
                    batch.push(built[again].clone());
                    continue;
                }
                let by = &signers[step.by];
                let target = &signers[step.key + if step.vary_key { i } else { 0 }];
                let deps = step.deps.iter().map(|&i| built[i].id.clone()).collect();
                let at = UnixMillis::new(built.len() as i64).unwrap();
                let mut op = match step.kind.as_str() {
                    "genesis" => create_genesis(by),
                    "add" => create_add_key(root, by, NewDevice::Signer(target), deps, at, None),
                    "remove" => create_remove_key(root, by, target.key(), deps, at),
                    kind => panic!("unknown operation {kind}"),
                }
                .unwrap();
                if step.invalid {
                    op.signature.value = "AA".into();
                }
                built.push(op.clone());
                batch.push(op);
            }
            held.extend(batch[..step.accepted].iter().map(|op| op.id.clone()));
            for store in stores {
                let result = store.add(root, &batch, &limits).await.unwrap();
                assert_eq!(result.accepted, batch[..step.accepted], "{}", case.name);
                assert_eq!(
                    result.invalid.len(),
                    if step.invalid { batch.len() } else { 0 }
                );
                let expected = step.refused.as_deref().map(|limit| match limit {
                    "opsPerSigner" => DeviceQuota::OpsPerSigner,
                    "addsPerSigner" => DeviceQuota::AddsPerSigner,
                    "opsPerIdentity" => DeviceQuota::OpsPerIdentity,
                    "keysPerIdentity" => DeviceQuota::KeysPerIdentity,
                    _ => panic!("unknown device quota"),
                });
                let refused = result
                    .refused
                    .iter()
                    .map(|refusal| refusal.limit)
                    .collect::<Vec<_>>();
                assert_eq!(
                    refused,
                    expected
                        .map_or_else(Vec::new, |limit| vec![limit; batch.len() - step.accepted])
                );
                assert_eq!(
                    store
                        .list(root)
                        .await
                        .unwrap()
                        .into_iter()
                        .map(|op| op.id)
                        .collect::<BTreeSet<_>>(),
                    held
                );
            }
        }
    }
}

#[test]
fn limits_cannot_admit_a_history_past_the_derivation_ceiling() {
    let signer = Ed25519Signer::from_seed(&[1; 32]);
    let limits = DeviceLimits {
        ops_per_identity: super::replay::MAX_DEVICE_HISTORY,
        ..DeviceLimits::default()
    };
    assert!(admit_device_ops(
        signer.key(),
        &[],
        &[create_genesis(&signer).unwrap()],
        &limits
    )
    .is_err());
}
