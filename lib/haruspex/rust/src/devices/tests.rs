use super::*;
use crate::identity::{verify_signature, Ed25519Signer};
use crate::social::UnixMillis;
use crate::testing::conformance::devices::{run, Fixture};

fn at(value: u32) -> UnixMillis {
    UnixMillis::new(i64::from(value)).unwrap()
}

#[test]
fn shared_vectors_match_canonical_bytes_ids_and_signatures() {
    let fixture = Fixture::load();
    for name in fixture.keys.keys() {
        assert_eq!(fixture.signer(name).key(), fixture.peer(name), "{name}");
    }
    for (name, vector) in fixture
        .ops
        .iter()
        .filter(|(name, _)| !fixture.interim(name))
    {
        let op = fixture.op(name);
        let bytes = device_op_statement_bytes(&op.statement).unwrap();
        assert_eq!(hex::encode(&bytes), vector.bytes_hex, "{name}");
        assert_eq!(device_op_id(&bytes), op.id, "{name}");
        assert!(
            verify_signature(&op.statement.by, &bytes, &op.signature),
            "{name}"
        );
        if let Some(accepted) = &op.accepted {
            assert!(
                verify_signature(&op.statement.key, &bytes, accepted),
                "{name}"
            );
        }
    }
}

#[test]
fn shared_replay_cases_match_full_derived_sets() {
    let fixture = Fixture::load();
    for case in fixture
        .cases
        .iter()
        .filter(|case| !fixture.interim(&case.name))
    {
        let input: Vec<_> = case.ops.iter().map(|name| fixture.op(name)).collect();
        let expected = &case.expected;
        assert_eq!(
            derive_device_set(&input).unwrap(),
            DeviceSet {
                identity: fixture.peer(&expected.identity).clone(),
                devices: expected
                    .devices
                    .iter()
                    .map(|name| fixture.entry(name))
                    .collect(),
                heads: expected
                    .heads
                    .iter()
                    .map(|name| fixture.id(name).into())
                    .collect(),
                rejected: fixture.rejected(expected),
            },
            "{}",
            case.name,
        );
    }
}

// when a shape stops reproducing, move it to the cases with its full expected set.
#[test]
fn known_rule_b_failures_still_reproduce() {
    let fixture = Fixture::load();
    for failure in &fixture.known_failures {
        let active = |names: &[&String]| {
            let ops: Vec<_> = names.iter().map(|name| fixture.op(name)).collect();
            let set = derive_device_set(&ops).unwrap();
            failure.never_active.iter().any(|name| {
                set.devices.iter().any(|device| {
                    &device.key == fixture.peer(name) && device.status == DeviceStatus::Active
                })
            })
        };
        let seen: Vec<_> = failure.seen.iter().collect();
        assert!(!active(&seen), "{}", failure.shape);
        let all = [seen.clone(), failure.unseen.iter().collect()].concat();
        let reproduces = failure.reproduces_in.iter().any(|runner| runner == "rust");
        assert_eq!(active(&all), reproduces, "{}", failure.shape);
    }
}

#[test]
fn builders_match_fixture_with_local_signers_or_remote_acceptance() {
    let fixture = Fixture::load();
    let [a, b, c] = ["a", "b", "c"].map(|name| fixture.signer(name));
    let genesis = create_genesis(&a).unwrap();
    assert_eq!(genesis, fixture.op("g"));
    let add = create_add_key(
        a.key(),
        &a,
        NewDevice::Signer(&b),
        vec![genesis.id.clone()],
        at(20),
        Some("laptop".into()),
    )
    .unwrap();
    assert_eq!(add, fixture.op("b"));
    let deps = vec![genesis.id, add.id.clone()];
    let accepted = accept_add_key(
        a.key(),
        b.key(),
        &c,
        deps.clone(),
        at(10),
        Some("phone".into()),
    )
    .unwrap();
    let child = create_add_key(
        a.key(),
        &b,
        NewDevice::Accepted {
            key: c.key(),
            accepted,
        },
        deps,
        at(10),
        Some("phone".into()),
    )
    .unwrap();
    let mut expected = fixture.op("child");
    expected.statement.deps.sort();
    assert_eq!(child, expected);
    assert_eq!(
        create_remove_key(a.key(), &a, b.key(), vec![add.id], at(30)).unwrap(),
        fixture.op("remove_b"),
    );
}

#[test]
fn labels_are_bounded_in_unicode_code_points_in_both_builders() {
    let fixture = Fixture::load();
    let [a, b] = ["a", "b"].map(|name| fixture.signer(name));
    let deps = vec![fixture.id("g").into()];
    let label = "\u{1f3a7}".repeat(64);
    let too_long = Some("\u{1f3a7}".repeat(65));
    assert!(matches!(
        accept_add_key(a.key(), a.key(), &b, deps.clone(), at(0), too_long.clone()),
        Err(DeviceOpError::Malformed(DeviceOpKind::AddKey)),
    ));
    assert!(matches!(
        create_add_key(
            a.key(),
            &a,
            NewDevice::Signer(&b),
            deps.clone(),
            at(0),
            too_long
        ),
        Err(DeviceOpError::Malformed(DeviceOpKind::AddKey)),
    ));
    let add = create_add_key(
        a.key(),
        &a,
        NewDevice::Signer(&b),
        deps,
        at(0),
        Some(label.clone()),
    )
    .unwrap();
    let set = derive_device_set(&[add, fixture.op("g")]).unwrap();
    assert_eq!(set.devices[1].label, Some(label));
}

#[test]
fn a_claimed_id_must_bind_the_statement() {
    let fixture = Fixture::load();
    let mut add = fixture.op("b");
    add.id = "0".repeat(64);
    assert_eq!(
        derive_device_set(&[fixture.op("g"), add.clone()])
            .unwrap()
            .rejected,
        [RejectedDeviceOp {
            id: add.id,
            reason: OpRejection::Malformed
        }],
    );
    assert!(matches!(
        derive_device_set(&[]),
        Err(DeviceOpError::NoIdentity)
    ));
}

#[test]
fn seeded_replay_is_order_independent_before_and_after_subset_growth() {
    let mut seed = 0xdecafbad_u32;
    let mut next = || {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        seed
    };
    for _ in 0..6 {
        let [a, b, c] = std::array::from_fn(|_| {
            Ed25519Signer::from_seed(&std::array::from_fn(|_| (next() >> 24) as u8))
        });
        let genesis = create_genesis(&a).unwrap();
        let add = create_add_key(
            a.key(),
            &a,
            NewDevice::Signer(&b),
            vec![genesis.id.clone()],
            at(next()),
            None,
        )
        .unwrap();
        let child = create_add_key(
            a.key(),
            &b,
            NewDevice::Signer(&c),
            vec![add.id.clone(), genesis.id.clone()],
            at(next()),
            None,
        )
        .unwrap();
        let remove_a =
            create_remove_key(a.key(), &b, a.key(), vec![child.id.clone()], at(next())).unwrap();
        let remove_b =
            create_remove_key(a.key(), &a, b.key(), vec![child.id.clone()], at(next())).unwrap();
        let child_id = child.id.clone();
        let mut subset = vec![genesis, add, child, remove_b.clone()];
        let mut full = subset.clone();
        full.push(remove_a.clone());
        let before = derive_device_set(&subset).unwrap();
        let after = derive_device_set(&full).unwrap();
        assert!(before.rejected.is_empty());
        let mut rejected_ids = [remove_a.id, remove_b.id];
        rejected_ids.sort();
        assert_eq!(
            after.rejected,
            rejected_ids.map(|id| RejectedDeviceOp {
                id,
                reason: OpRejection::SignerNotActive,
            })
        );
        assert_eq!(after.heads, [child_id]);
        for _ in 0..8 {
            for (input, expected) in [(&mut subset, &before), (&mut full, &after)] {
                for i in (1..input.len()).rev() {
                    input.swap(i, next() as usize % (i + 1));
                }
                assert_eq!(&derive_device_set(input).unwrap(), expected);
            }
        }
    }
}

#[test]
fn a_removed_signer_cannot_change_the_active_set_by_racing_its_removal() {
    fn active(set: DeviceSet) -> Vec<IdentityRef> {
        set.devices
            .into_iter()
            .filter(|entry| entry.status == DeviceStatus::Active)
            .map(|entry| entry.key)
            .collect()
    }
    let fixture = Fixture::load();
    let base = ["g", "b", "remove_b"].map(|name| fixture.op(name));
    let expected = active(derive_device_set(&base).unwrap());
    let b = fixture.signer("b");
    let d = fixture.signer("d");
    let mut seed = 0x4ea3_u32;
    let mut lower = 0;
    for _ in 0..24 {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        let add = create_add_key(
            fixture.peer("a"),
            &b,
            NewDevice::Signer(&d),
            vec![fixture.id("b").into()],
            at(seed),
            None,
        )
        .unwrap();
        lower += usize::from(add.id < base[2].id);
        let mut input = base.to_vec();
        input.push(add.clone());
        let result = derive_device_set(&input).unwrap();
        assert_eq!(
            result.rejected,
            [RejectedDeviceOp {
                id: add.id,
                reason: OpRejection::SignerRemoved
            }]
        );
        assert_eq!(active(result), expected);
    }
    assert!((1..24).contains(&lower));
}

// a removed key's counter-removal of a removal signer is a standoff by rule (a), so unseen removals
// here only target keys that sign no removal.
#[test]
fn unseen_ops_by_an_effectively_removed_key_never_change_generated_active_sets() {
    fn active(set: &DeviceSet) -> Vec<IdentityRef> {
        set.devices
            .iter()
            .filter(|entry| entry.status == DeviceStatus::Active)
            .map(|entry| entry.key.clone())
            .collect()
    }
    let mut seed = 0x5eed0_u32;
    let mut next = || {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        seed
    };
    let mut checked = 0;
    for _ in 0..48 {
        let pool: [Ed25519Signer; 7] = std::array::from_fn(|_| {
            Ed25519Signer::from_seed(&std::array::from_fn(|_| (next() >> 24) as u8))
        });
        let identity = pool[0].key();
        let mut ops = vec![create_genesis(&pool[0]).unwrap()];
        let mut added = vec![0];
        let mut fresh = 1;
        fn deps(ops: &[DeviceOp], latest: bool, next: &mut dyn FnMut() -> u32) -> Vec<String> {
            let first = if latest {
                ops.len() - 1
            } else {
                next() as usize % ops.len()
            };
            let mut deps = vec![
                ops[first].id.clone(),
                ops[next() as usize % ops.len()].id.clone(),
            ];
            deps.sort();
            deps.dedup();
            deps
        }
        for _ in 0..6 {
            let by = &pool[added[next() as usize % added.len()]];
            let op_deps = deps(&ops, true, &mut next);
            let time = at(next());
            if fresh < 5 && next() % 2 == 0 {
                let key = &pool[fresh];
                added.push(fresh);
                fresh += 1;
                ops.push(
                    create_add_key(identity, by, NewDevice::Signer(key), op_deps, time, None)
                        .unwrap(),
                );
            } else {
                let target = pool[added[next() as usize % added.len()]].key();
                ops.push(create_remove_key(identity, by, target, op_deps, time).unwrap());
            }
        }
        let base = derive_device_set(&ops).unwrap();
        let removers: Vec<_> = ops
            .iter()
            .filter(|op| op.statement.kind == DeviceOpKind::RemoveKey)
            .map(|op| op.statement.by.clone())
            .collect();
        let effective: Vec<_> = ops
            .iter()
            .filter(|op| {
                op.statement.kind == DeviceOpKind::RemoveKey
                    && base.rejected.iter().all(|rejected| rejected.id != op.id)
            })
            .cloned()
            .collect();
        for removal in effective {
            let removed = pool
                .iter()
                .find(|signer| *signer.key() == removal.statement.key)
                .unwrap();
            let op_deps = deps(&ops, false, &mut next);
            let extra = &pool[5];
            let add = create_add_key(
                identity,
                removed,
                NewDevice::Signer(extra),
                op_deps.clone(),
                at(next()),
                None,
            )
            .unwrap();
            let follow = create_add_key(
                identity,
                extra,
                NewDevice::Signer(&pool[6]),
                vec![add.id.clone()],
                at(next()),
                None,
            )
            .unwrap();
            let mut input = ops.clone();
            input.extend([add, follow]);
            let targets: Vec<_> = added
                .iter()
                .map(|&index| pool[index].key())
                .filter(|key| !removers.contains(key))
                .collect();
            if !targets.is_empty() {
                let target = targets[next() as usize % targets.len()];
                input.push(
                    create_remove_key(identity, removed, target, op_deps, at(next())).unwrap(),
                );
            }
            let result = derive_device_set(&input).unwrap();
            assert_eq!(active(&result), active(&base));
            assert!(result.devices.iter().all(|entry| entry.key != *extra.key()));
            checked += 1;
        }
    }
    assert!(checked > 0);
}

#[tokio::test]
async fn memory_store_conforms() {
    run(&MemoryDeviceOpStore::default()).await;
}

#[tokio::test]
async fn sqlite_store_conforms() {
    run(&sqlite::SqliteDeviceOpStore::new(
        crate::testing::open_in_memory().await,
    ))
    .await;
}
