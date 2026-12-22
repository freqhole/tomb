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
        let (winner, loser) = if remove_a.id < remove_b.id {
            (remove_a, remove_b)
        } else {
            (remove_b, remove_a)
        };
        let mut subset = vec![genesis, add, child, loser];
        let mut full = subset.clone();
        full.push(winner.clone());
        let before = derive_device_set(&subset).unwrap();
        let after = derive_device_set(&full).unwrap();
        assert!(before.rejected.is_empty());
        assert_eq!(
            after.rejected,
            [RejectedDeviceOp {
                id: subset.last().unwrap().id.clone(),
                reason: OpRejection::SignerNotActive,
            }]
        );
        assert_eq!(after.heads, [winner.id]);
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
