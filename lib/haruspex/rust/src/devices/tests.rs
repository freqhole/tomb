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
    for (name, vector) in &fixture.ops {
        let op = fixture.op(name);
        assert_eq!(
            serde_json::to_value(&op).unwrap(),
            fixture.op_value(name),
            "{name}"
        );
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
    for case in &fixture.cases {
        let input: Vec<_> = case.ops.iter().map(|name| fixture.op(name)).collect();
        let expected = &case.expected;
        if let Some(version) = expected.rules_too_new {
            assert!(
                matches!(
                    derive_device_set(fixture.peer("a"), &input),
                    Err(DeviceOpError::DeviceRulesTooNew { rules, .. }) if rules == version
                ),
                "{}",
                case.name
            );
            continue;
        }
        let identity = fixture.peer(&expected.identity);
        let mut degraded: Vec<_> = expected
            .degraded
            .iter()
            .map(|name| fixture.id(name).to_owned())
            .collect();
        degraded.sort();
        assert_eq!(
            derive_device_set(identity, &input).unwrap(),
            DeviceSet {
                identity: identity.clone(),
                rules: DEVICE_RULES,
                retired: false,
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
                degraded,
            },
            "{}",
            case.name,
        );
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
    let set = derive_device_set(a.key(), &[add, fixture.op("g")]).unwrap();
    assert_eq!(set.devices[1].label, Some(label));
}

#[test]
fn a_claimed_id_must_bind_the_statement() {
    let fixture = Fixture::load();
    let mut add = fixture.op("b");
    add.id = "0".repeat(64);
    assert_eq!(
        derive_device_set(fixture.peer("a"), &[fixture.op("g"), add.clone()])
            .unwrap()
            .rejected,
        [RejectedDeviceOp {
            id: add.id,
            reason: OpRejection::Malformed
        }],
    );
    assert!(derive_device_set(fixture.peer("a"), &[])
        .unwrap()
        .devices
        .is_empty());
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
        let mut subset = vec![genesis, add, child, remove_b.clone()];
        let mut full = subset.clone();
        full.push(remove_a.clone());
        let before = derive_device_set(a.key(), &subset).unwrap();
        let after = derive_device_set(a.key(), &full).unwrap();
        assert!(before.rejected.is_empty());
        let mut rejected_ids = [remove_a.id, remove_b.id];
        rejected_ids.sort();
        assert!(after.rejected.is_empty());
        assert_eq!(after.degraded, rejected_ids);
        assert_eq!(after.heads, rejected_ids);
        for _ in 0..8 {
            for (input, expected) in [(&mut subset, &before), (&mut full, &after)] {
                for i in (1..input.len()).rev() {
                    input.swap(i, next() as usize % (i + 1));
                }
                assert_eq!(&derive_device_set(a.key(), input).unwrap(), expected);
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
    let expected = active(derive_device_set(fixture.peer("a"), &base).unwrap());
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
        let result = derive_device_set(fixture.peer("a"), &input).unwrap();
        assert_eq!(result.degraded, [add.id]);
        assert!(result
            .devices
            .iter()
            .any(|entry| &entry.key == d.key() && entry.status == DeviceStatus::Suspended));
        assert_eq!(active(result), expected);
    }
    assert!((1..24).contains(&lower));
}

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
        let base = derive_device_set(identity, &ops).unwrap();
        let effective: Vec<_> = base
            .devices
            .iter()
            .filter(|entry| entry.status == DeviceStatus::Removed)
            .collect();
        for removal in effective {
            let removed = pool
                .iter()
                .find(|signer| *signer.key() == removal.key)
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
            let targets: Vec<_> = added.iter().map(|&index| pool[index].key()).collect();
            if !targets.is_empty() {
                let target = targets[next() as usize % targets.len()];
                input.push(
                    create_remove_key(identity, removed, target, op_deps, at(next())).unwrap(),
                );
            }
            let result = derive_device_set(identity, &input).unwrap();
            let active = active(&result);
            let originally_active: Vec<_> = base
                .devices
                .iter()
                .filter(|entry| entry.status == DeviceStatus::Active)
                .map(|entry| &entry.key)
                .collect();
            assert!(active.iter().all(|key| originally_active.contains(&key)));
            assert!(!active.contains(extra.key()));
            checked += 1;
        }
    }
    assert!(checked > 0);
}

#[test]
fn sync_batches_decode_and_admit_every_op() {
    use crate::protocol::codec::{DeviceOpsMessage, DEVICE_OPS_KINDS};
    use crate::protocol::{decode_with_registry, RegisteredMessage};
    use crate::sync::messages::{SyncMessageBody, SYNC_MESSAGE_KINDS};

    let fixture = Fixture::load();
    let identity = fixture.peer("a");
    for batch in &fixture.batches {
        let ops: Vec<_> = batch
            .ops
            .iter()
            .map(|name| fixture.op_value(name))
            .collect();
        let sync = serde_json::json!({"type": "haruspex:sync-ops", "v": 1, "ops": ops});
        let Ok(RegisteredMessage::Registered(message)) =
            decode_with_registry(sync, SYNC_MESSAGE_KINDS)
        else {
            panic!("{}", batch.name);
        };
        let SyncMessageBody::Ops { ops: synced } = message.body else {
            panic!("{}", batch.name);
        };
        let direct = serde_json::json!({
            "type": "haruspex:device-ops", "v": 1, "identity": identity, "ops": ops,
        });
        let Ok(RegisteredMessage::Registered(DeviceOpsMessage { ops: direct, .. })) =
            decode_with_registry(direct, DEVICE_OPS_KINDS)
        else {
            panic!("{}", batch.name);
        };
        assert_eq!(synced, direct, "{}", batch.name);
        let admitted = admit_device_ops(identity, &[], &synced, &DeviceLimits::default()).unwrap();
        assert_eq!(admitted.accepted, synced, "{}", batch.name);
        assert!(derive_device_set(identity, &synced)
            .unwrap()
            .rejected
            .is_empty());
    }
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
