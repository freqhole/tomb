use super::*;
use crate::social::UnixMillis;
use crate::testing::conformance::devices::Fixture;

fn at(value: u32) -> UnixMillis {
    UnixMillis::new(i64::from(value)).unwrap()
}

fn label(set: &DeviceSet, key: &IdentityRef) -> Option<String> {
    let entry = set.devices.iter().find(|entry| &entry.key == key);
    entry.and_then(|entry| entry.label.clone())
}

#[test]
fn the_builder_matches_the_shared_rename_vectors() {
    let fixture = Fixture::load();
    let [a, b] = ["a", "b"].map(|name| fixture.signer(name));
    let deps = |name: &str| vec![fixture.id(name).to_owned()];
    let built = [
        ("rename_b", &a, &b, "b", 50, "studio"),
        ("rename_b_again", &b, &b, "rename_b", 45, "desk"),
        ("rename_a", &b, &a, "b", 60, "home"),
    ];
    for (name, by, key, dep, time, text) in built {
        let op = create_rename_key(a.key(), by, key.key(), deps(dep), at(time), text.into());
        assert_eq!(op.unwrap(), fixture.op(name), "{name}");
    }
}

#[test]
fn rename_labels_follow_the_add_label_bound_and_cannot_be_empty() {
    let fixture = Fixture::load();
    let a = fixture.signer("a");
    let rename = |label: String| {
        create_rename_key(
            a.key(),
            &a,
            a.key(),
            vec![fixture.id("g").into()],
            at(1),
            label,
        )
    };
    for bad in [String::new(), "\u{1f3a7}".repeat(65)] {
        assert!(matches!(
            rename(bad),
            Err(DeviceOpError::Malformed(DeviceOpKind::RenameKey))
        ));
    }
    let longest = "\u{1f3a7}".repeat(64);
    let op = rename(longest.clone()).unwrap();
    let set = derive_device_set(a.key(), &[fixture.op("g"), op]).unwrap();
    assert_eq!(label(&set, a.key()), Some(longest));
}

#[test]
fn only_an_active_device_of_the_identity_can_rename() {
    let fixture = Fixture::load();
    let [a, b, d] = ["a", "b", "d"].map(|name| fixture.signer(name));
    let deps = vec![fixture.id("b").to_owned()];
    let rename = |identity, by, key| {
        create_rename_key(identity, by, key, deps.clone(), at(70), "mine".into()).unwrap()
    };
    let stranger = rename(a.key(), &d, b.key());
    let other_identity = rename(d.key(), &d, b.key());
    let unknown_target = rename(a.key(), &a, d.key());
    let ops = [
        fixture.op("g"),
        fixture.op("b"),
        stranger.clone(),
        other_identity.clone(),
        unknown_target.clone(),
    ];
    let set = derive_device_set(a.key(), &ops).unwrap();
    assert_eq!(label(&set, b.key()).as_deref(), Some("laptop"));
    let reason = |op: &DeviceOp| {
        let entry = set.rejected.iter().find(|entry| entry.id == op.id);
        entry.map(|entry| entry.reason)
    };
    assert_eq!(reason(&stranger), Some(OpRejection::SignerNotActive));
    assert_eq!(reason(&other_identity), Some(OpRejection::WrongIdentity));
    assert_eq!(reason(&unknown_target), Some(OpRejection::Malformed));
}

#[test]
fn an_older_reader_keeps_a_rename_without_effect_or_error() {
    let fixture = Fixture::load();
    let rename = fixture.op("rename_b");
    let mut old = rename.clone();
    // what rules without the rename kind decode from the same signed bytes.
    old.statement.kind = DeviceOpKind::Unknown;
    old.statement.unknown_kind = Some("rename_key".into());
    assert_eq!(
        device_op_statement_bytes(&old.statement).unwrap(),
        device_op_statement_bytes(&rename.statement).unwrap(),
    );
    let ops = [fixture.op("g"), fixture.op("b"), old];
    let set = derive_device_set(fixture.peer("a"), &ops).unwrap();
    assert!(set.rejected.is_empty());
    assert_eq!(set.heads, [rename.id]);
    assert_eq!(label(&set, fixture.peer("b")).as_deref(), Some("laptop"));
}

#[tokio::test]
async fn stale_replayed_and_forged_renames_never_win_after_the_store_reopens() {
    let fixture = Fixture::load();
    let identity = fixture.peer("a");
    for (first, late) in [
        (["g", "b", "rename_b"], "rename_b_concurrent"),
        (["g", "b", "rename_b_concurrent"], "rename_b"),
    ] {
        let pool = crate::testing::open_in_memory().await;
        let reopen = || sqlite::SqliteDeviceOpStore::new(pool.clone());
        let put = |names: &[&str]| {
            let ops: Vec<_> = names.iter().map(|name| fixture.op(name)).collect();
            async move { reopen().put(identity, &ops).await }
        };
        let current = || async {
            let held = reopen().list(identity).await.unwrap();
            label(
                &derive_device_set(identity, &held).unwrap(),
                fixture.peer("b"),
            )
        };
        put(&first).await.unwrap();
        put(&[late]).await.unwrap();
        assert_eq!(current().await.as_deref(), Some("studio"), "{late}");
        put(&["rename_b_concurrent", "rename_b"]).await.unwrap();
        assert!(put(&["forged_rename"]).await.is_ok());
        assert_eq!(current().await.as_deref(), Some("studio"), "{late}");
    }
}
