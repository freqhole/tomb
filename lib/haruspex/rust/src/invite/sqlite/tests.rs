use super::*;
use crate::sqlite::test_pool;

async fn store() -> SqliteInviteStore {
    SqliteInviteStore::new(test_pool().await)
}

async fn seed_identity(store: &SqliteInviteStore, id: Uuid) {
    let id_str = id.to_string();
    sqlx::query("INSERT INTO identityz (id, created_at) VALUES (?1, ?2)")
        .bind(&id_str)
        .bind(100)
        .execute(&store.pool)
        .await
        .unwrap();
}

fn invite(code: &str) -> InviteCode {
    InviteCode {
        id: Uuid::new_v4(),
        code: code.to_string(),
        code_type: InviteCodeType::Invite,
        grants_role: Role::Member,
        link_for_user_id: None,
        link_expires_at: None,
        created_at: 100,
        used_at: None,
        used_by: None,
        is_active: true,
        max_uses: 1,
        use_count: 0,
        resource: None,
        recipient: None,
    }
}

#[tokio::test]
async fn create_then_find_round_trips() {
    let store = store().await;
    let created = store.create_invite(invite("AAAA-BBBB")).await.unwrap();

    let fetched = store.find_by_code("AAAA-BBBB").await.unwrap().unwrap();
    assert_eq!(fetched, created);
}

#[tokio::test]
async fn find_by_code_missing_returns_none() {
    let store = store().await;
    assert!(store.find_by_code("nope").await.unwrap().is_none());
}

#[tokio::test]
async fn duplicate_code_is_rejected() {
    let store = store().await;
    store.create_invite(invite("AAAA-BBBB")).await.unwrap();

    let err = store.create_invite(invite("AAAA-BBBB")).await.unwrap_err();
    assert!(matches!(err, StoreError::Conflict(_)));
}

#[tokio::test]
async fn redeem_stamps_used_at_and_used_by() {
    let store = store().await;
    store.create_invite(invite("AAAA-BBBB")).await.unwrap();
    let redeemer = Uuid::new_v4();
    seed_identity(&store, redeemer).await;

    let used = store.redeem("AAAA-BBBB", redeemer, 200).await.unwrap();

    assert_eq!(used.used_at, Some(200));
    assert_eq!(used.used_by, Some(redeemer));
    assert_eq!(used.use_count, 1);
    assert!(!used.is_valid_for_use(300));
}

#[tokio::test]
async fn multi_use_invite_can_be_redeemed_by_several_devices() {
    let store = store().await;
    let mut i = invite("FAMI-LYPI");
    i.max_uses = 3;
    store.create_invite(i).await.unwrap();
    let first = Uuid::new_v4();
    let second = Uuid::new_v4();
    seed_identity(&store, first).await;
    seed_identity(&store, second).await;

    let after_first = store.redeem("FAMI-LYPI", first, 200).await.unwrap();
    assert_eq!(after_first.use_count, 1);
    assert_eq!(after_first.used_by, Some(first));
    assert!(after_first.is_valid_for_use(300));

    let after_second = store.redeem("FAMI-LYPI", second, 300).await.unwrap();
    assert_eq!(after_second.use_count, 2);
    // the legacy singular columns still reflect the FIRST redemption only.
    assert_eq!(after_second.used_by, Some(first));
    assert!(after_second.is_valid_for_use(400));
}

#[tokio::test]
async fn multi_use_invite_becomes_invalid_once_quota_reached() {
    let store = store().await;
    let mut i = invite("QUOT-A123");
    i.max_uses = 1;
    store.create_invite(i).await.unwrap();
    let redeemer = Uuid::new_v4();
    seed_identity(&store, redeemer).await;

    let used = store.redeem("QUOT-A123", redeemer, 200).await.unwrap();
    assert!(!used.is_valid_for_use(300));
}

#[tokio::test]
async fn concurrent_redemptions_cannot_exceed_single_use_quota() {
    let store = store().await;
    store.create_invite(invite("RACE-CODE")).await.unwrap();
    let first = Uuid::new_v4();
    let second = Uuid::new_v4();
    seed_identity(&store, first).await;
    seed_identity(&store, second).await;

    let (first_result, second_result) = tokio::join!(
        store.redeem("RACE-CODE", first, 200),
        store.redeem("RACE-CODE", second, 200)
    );

    assert_eq!(first_result.is_ok() as u8 + second_result.is_ok() as u8, 1);
    assert!(matches!(
        first_result.and(second_result),
        Err(StoreError::Conflict(_))
    ));
    let invite = store.find_by_code("RACE-CODE").await.unwrap().unwrap();
    assert_eq!(invite.use_count, 1);
    let (redemptions,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM invite_code_redemptionz")
        .fetch_one(&store.pool)
        .await
        .unwrap();
    assert_eq!(redemptions, 1);
}

#[tokio::test]
async fn expired_account_link_cannot_be_redeemed() {
    let store = store().await;
    let target = Uuid::new_v4();
    let redeemer = Uuid::new_v4();
    seed_identity(&store, target).await;
    seed_identity(&store, redeemer).await;
    let mut code = invite("OLD-LINK");
    code.code_type = InviteCodeType::AccountLink;
    code.link_for_user_id = Some(target);
    code.link_expires_at = Some(199);
    store.create_invite(code).await.unwrap();

    let result = store.redeem("OLD-LINK", redeemer, 200).await;

    assert!(matches!(result, Err(StoreError::Conflict(_))));
    let invite = store.find_by_code("OLD-LINK").await.unwrap().unwrap();
    assert_eq!(invite.use_count, 0);
}

#[tokio::test]
async fn redemption_agrees_with_shared_invite_availability() {
    let store = store().await;
    let redeemer = Uuid::new_v4();
    seed_identity(&store, redeemer).await;

    for (code, expiry, active, limit, now, attempts) in [
        ("at-expiry", Some(200), true, 1, 200, 2),
        ("past-expiry", Some(200), true, 1, 201, 1),
        ("inactive", None, false, 1, 200, 1),
        ("unlimited", None, true, -1, 200, 2),
    ] {
        let mut item = invite(code);
        item.link_expires_at = expiry;
        item.is_active = active;
        item.max_uses = limit;
        store.create_invite(item).await.unwrap();

        for _ in 0..attempts {
            let current = store.find_by_code(code).await.unwrap().unwrap();
            let result = store.redeem(code, redeemer, now).await;
            if current.is_valid_for_use(now) {
                assert!(result.is_ok(), "{code}: {result:?}");
            } else {
                assert!(matches!(result, Err(StoreError::Conflict(_))), "{code}");
            }
        }
    }
}

#[tokio::test]
async fn account_link_device_is_atomic_and_single_use() {
    let store = store().await;
    let target = Uuid::new_v4();
    let other = Uuid::new_v4();
    seed_identity(&store, target).await;
    seed_identity(&store, other).await;
    let mut code = invite("LINK-DEVICE");
    code.code_type = InviteCodeType::AccountLink;
    code.link_for_user_id = Some(target);
    code.link_expires_at = Some(300);
    store.create_invite(code).await.unwrap();

    let device = |identity_id, node_id: &str| DeviceNode {
        identity_id,
        node_id: node_id.to_string(),
        instance_name: None,
        created_at: 200,
        last_seen_at: 200,
        deleted_at: None,
    };
    store.create_invite(invite("REGULAR")).await.unwrap();
    assert!(store
        .redeem_account_link_device("REGULAR", device(target, "regular"), 200)
        .await
        .is_err());
    assert_eq!(
        store
            .find_by_code("REGULAR")
            .await
            .unwrap()
            .unwrap()
            .use_count,
        0
    );
    let identities = crate::identity::sqlite::SqliteIdentityStore::new(store.pool.clone());
    use crate::identity::IdentityStore;
    identities
        .add_device(device(other, "occupied"))
        .await
        .unwrap();

    for invalid in [device(other, "wrong-target"), device(target, "occupied")] {
        assert!(store
            .redeem_account_link_device("LINK-DEVICE", invalid, 200)
            .await
            .is_err());
        assert_eq!(
            store
                .find_by_code("LINK-DEVICE")
                .await
                .unwrap()
                .unwrap()
                .use_count,
            0
        );
    }
    assert!(store
        .redeem_account_link_device("LINK-DEVICE", device(target, "expired"), 301)
        .await
        .is_err());
    assert_eq!(
        store
            .find_by_code("LINK-DEVICE")
            .await
            .unwrap()
            .unwrap()
            .use_count,
        0
    );
    assert!(identities
        .resolve_device("wrong-target")
        .await
        .unwrap()
        .is_none());
    assert!(identities
        .resolve_device("expired")
        .await
        .unwrap()
        .is_none());
    sqlx::query("UPDATE identityz SET deleted_at = 199 WHERE id = ?1")
        .bind(target.to_string())
        .execute(&store.pool)
        .await
        .unwrap();
    assert!(store
        .redeem_account_link_device("LINK-DEVICE", device(target, "inactive"), 200)
        .await
        .is_err());
    assert_eq!(
        store
            .find_by_code("LINK-DEVICE")
            .await
            .unwrap()
            .unwrap()
            .use_count,
        0
    );
    sqlx::query("UPDATE identityz SET deleted_at = NULL WHERE id = ?1")
        .bind(target.to_string())
        .execute(&store.pool)
        .await
        .unwrap();
    let (first, second) = tokio::join!(
        store.redeem_account_link_device("LINK-DEVICE", device(target, "first"), 200),
        store.redeem_account_link_device("LINK-DEVICE", device(target, "second"), 200)
    );
    assert_eq!(first.is_ok() as u8 + second.is_ok() as u8, 1);
    let nodes = identities.devices_for_identity(target).await.unwrap();
    assert_eq!(nodes.len(), 1);
    assert_eq!(
        store
            .find_by_code("LINK-DEVICE")
            .await
            .unwrap()
            .unwrap()
            .use_count,
        1
    );
}

#[tokio::test]
async fn account_link_without_device_checks_target_and_consumes_once() {
    let store = store().await;
    let target = Uuid::new_v4();
    let other = Uuid::new_v4();
    seed_identity(&store, target).await;
    seed_identity(&store, other).await;
    let mut code = invite("ACCOUNT-LINK");
    code.code_type = InviteCodeType::AccountLink;
    code.link_for_user_id = Some(target);
    code.link_expires_at = Some(300);
    store.create_invite(code).await.unwrap();

    let wrong_device = DeviceNode {
        identity_id: other,
        node_id: "wrong-identity".to_string(),
        instance_name: None,
        created_at: 200,
        last_seen_at: 200,
        deleted_at: None,
    };
    assert!(store
        .redeem_account_link("ACCOUNT-LINK", target, Some(wrong_device), 200)
        .await
        .is_err());
    assert!(store
        .redeem_account_link("ACCOUNT-LINK", other, None, 200)
        .await
        .is_err());
    sqlx::query("UPDATE identityz SET deleted_at = 199 WHERE id = ?1")
        .bind(target.to_string())
        .execute(&store.pool)
        .await
        .unwrap();
    assert!(store
        .redeem_account_link("ACCOUNT-LINK", target, None, 200)
        .await
        .is_err());
    assert_eq!(
        store
            .find_by_code("ACCOUNT-LINK")
            .await
            .unwrap()
            .unwrap()
            .use_count,
        0
    );
    sqlx::query("UPDATE identityz SET deleted_at = NULL WHERE id = ?1")
        .bind(target.to_string())
        .execute(&store.pool)
        .await
        .unwrap();
    assert!(store
        .redeem_account_link("ACCOUNT-LINK", target, None, 200)
        .await
        .unwrap()
        .is_none());
    assert!(store
        .redeem_account_link("ACCOUNT-LINK", target, None, 200)
        .await
        .is_err());
}

#[tokio::test]
async fn deactivate_flips_is_active() {
    let store = store().await;
    store.create_invite(invite("AAAA-BBBB")).await.unwrap();
    store.deactivate("AAAA-BBBB").await.unwrap();

    let fetched = store.find_by_code("AAAA-BBBB").await.unwrap().unwrap();
    assert!(!fetched.is_active);
    assert!(!fetched.is_valid_for_use(1000));
}

#[tokio::test]
async fn list_active_excludes_deactivated_codes() {
    let store = store().await;
    store.create_invite(invite("AAAA-BBBB")).await.unwrap();
    store.create_invite(invite("CCCC-DDDD")).await.unwrap();
    store.deactivate("CCCC-DDDD").await.unwrap();

    let active = store.list_active().await.unwrap();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0].code, "AAAA-BBBB");
}

#[tokio::test]
async fn identity_scoped_invite_management_preserves_visibility_and_ownership() {
    let store = store().await;
    let owner = Uuid::new_v4();
    let other = Uuid::new_v4();
    seed_identity(&store, owner).await;
    seed_identity(&store, other).await;

    for (code, target, created, kind, active, expiry) in [
        (
            "expired",
            owner,
            100,
            InviteCodeType::AccountLink,
            true,
            Some(1),
        ),
        (
            "recent",
            owner,
            200,
            InviteCodeType::AccountLink,
            true,
            None,
        ),
        ("used", owner, 300, InviteCodeType::AccountLink, true, None),
        (
            "inactive",
            owner,
            400,
            InviteCodeType::AccountLink,
            false,
            None,
        ),
        ("other", other, 500, InviteCodeType::AccountLink, true, None),
        ("regular", owner, 600, InviteCodeType::Invite, true, None),
    ] {
        let mut item = invite(code);
        item.link_for_user_id = Some(target);
        item.created_at = created;
        item.code_type = kind;
        item.is_active = active;
        item.link_expires_at = expiry;
        store.create_invite(item).await.unwrap();
    }
    store.redeem("used", owner, 700).await.unwrap();
    let visible = store.list_account_links(owner).await.unwrap();
    assert_eq!(
        visible
            .iter()
            .map(|item| item.code.as_str())
            .collect::<Vec<_>>(),
        vec!["recent", "expired"]
    );
    assert!(!store
        .deactivate_for_identity("recent", other)
        .await
        .unwrap());
    assert!(!store
        .deactivate_for_identity("inactive", owner)
        .await
        .unwrap());
    assert!(store
        .deactivate_for_identity("regular", owner)
        .await
        .unwrap());
    assert!(store
        .deactivate_for_identity("recent", owner)
        .await
        .unwrap());
    assert!(!store
        .deactivate_for_identity("recent", owner)
        .await
        .unwrap());

    sqlx::query("UPDATE invite_codez SET link_for_user_id = ?1 WHERE code = 'expired'")
        .bind(other.to_string())
        .execute(&store.pool)
        .await
        .unwrap();
    assert!(!store
        .deactivate_for_identity("expired", owner)
        .await
        .unwrap());
    assert!(
        store
            .find_by_code("expired")
            .await
            .unwrap()
            .unwrap()
            .is_active
    );
}

#[tokio::test]
async fn account_link_round_trips_link_fields() {
    let store = store().await;
    let target = Uuid::new_v4();
    seed_identity(&store, target).await;
    let mut i = invite("LINK-CODE");
    i.code_type = InviteCodeType::AccountLink;
    i.link_for_user_id = Some(target);
    i.link_expires_at = Some(9999);
    store.create_invite(i).await.unwrap();

    let fetched = store.find_by_code("LINK-CODE").await.unwrap().unwrap();
    assert!(fetched.is_account_link());
    assert_eq!(fetched.link_for_user_id, Some(target));
    assert_eq!(fetched.link_expires_at, Some(9999));
}

/// a verified key the wall authority has never seen joins through an app
/// invite; every other refusal still holds and nothing else writes a row.
#[tokio::test]
async fn app_invite_admits_a_new_person_only_on_redeem() {
    use crate::acl::sqlite::{SqliteGrantStore, SqliteResourceHost};
    use crate::acl::{GrantStore, ResourceHost, ResourcePolicy, RoleGrant, Subject};
    use crate::identity::{Ed25519Signer, PeerKey};
    use crate::invite::{AppInviteStatus, NewResourceInvite};

    let store = store().await;
    let pool = store.pool.clone();
    let host = SqliteResourceHost::new(pool.clone());
    let grants = SqliteGrantStore::new(pool.clone());
    let wall = Resource::app("wall");
    host.set_policy(&wall, &ResourcePolicy::default())
        .await
        .unwrap();
    let key = |seed: u8| Ed25519Signer::from_seed(&[seed; 32]).key().clone();
    let seed_member = |id: Uuid, key: PeerKey, role: Role| {
        let (pool, grants, wall) = (pool.clone(), &grants, wall.clone());
        async move {
            seed_identity(&SqliteInviteStore::new(pool.clone()), id).await;
            sqlx::query("INSERT INTO device_nodez (identity_id, node_id, last_seen_at) VALUES (?1, ?2, 100)")
                .bind(id.to_string())
                .bind(key.canonical_text().unwrap())
                .execute(&pool)
                .await
                .unwrap();
            grants
                .grant(RoleGrant {
                    subject: Subject::Identity { identity_id: id },
                    resource: wall,
                    role,
                    granted_by: "seed".into(),
                    granted_at: 100,
                    expires_at: None,
                    removed_at: None,
                })
                .await
                .unwrap();
        }
    };
    let admin = Uuid::new_v4();
    seed_member(admin, key(1), Role::Admin).await;
    seed_member(Uuid::new_v4(), key(2), Role::Blocked).await;
    seed_member(Uuid::new_v4(), key(6), Role::Member).await;
    sqlx::query("UPDATE device_nodez SET deleted_at = 150 WHERE node_id = ?1")
        .bind(key(6).canonical_text().unwrap())
        .execute(&pool)
        .await
        .unwrap();
    let rows = || async {
        sqlx::query_as::<_, (i64, i64)>(
            "SELECT (SELECT COUNT(*) FROM identityz), (SELECT COUNT(*) FROM device_nodez)",
        )
        .fetch_one(&pool)
        .await
        .unwrap()
    };
    let issue = |code: &'static str, recipient: Option<&PeerKey>| {
        let invite = NewResourceInvite {
            grants_role: Role::Viewer,
            expires_hours: None,
            max_uses: 1,
            recipient: recipient.map(|key| key.canonical_text().unwrap()),
        };
        let (pool, wall) = (pool.clone(), wall.clone());
        async move {
            resource::create(&pool, admin, &wall, &invite, &[code.to_string()], 200)
                .await
                .unwrap();
        }
    };
    let (open, bound) = ("open-wall-invite-0001", "bound-wall-invite-0001");
    issue(open, None).await;
    issue(bound, Some(&key(9))).await;
    let before = rows().await;

    // preview never writes, for a new person or a blocked one.
    for seed in [3, 2] {
        let answer = host
            .inspect_invite(&wall, open, &key(seed), 300)
            .await
            .unwrap();
        let expected = if seed == 3 {
            AppInviteStatus::Available
        } else {
            AppInviteStatus::Unavailable
        };
        assert_eq!(answer.status, expected);
    }
    assert_eq!(rows().await, before);

    // a bound code refuses a different new person and leaves nothing behind;
    // a blocked identity and a removed device still refuse.
    for (code, seed) in [(bound, 4), (open, 2), (open, 6)] {
        let answer = host
            .redeem_invite(&wall, code, &key(seed), 300)
            .await
            .unwrap();
        assert_eq!(answer.status, AppInviteStatus::Unavailable);
    }
    assert_eq!(rows().await, before);
    assert!(matches!(
        host.standing(&wall, &key(4)).await,
        Err(StoreError::NotFound)
    ));

    // a new person redeems the one-use code and is a viewer afterwards.
    let joined = host.redeem_invite(&wall, open, &key(3), 300).await.unwrap();
    assert_eq!(
        (joined.status, joined.role),
        (AppInviteStatus::Joined, Some(Role::Viewer))
    );
    assert_eq!(rows().await, (before.0 + 1, before.1 + 1));
    let standing = host.standing(&wall, &key(3)).await.unwrap().unwrap();
    assert_eq!(standing.role, Role::Viewer);

    // the used code refuses a second new person, who stays unknown.
    let second = host.redeem_invite(&wall, open, &key(5), 300).await.unwrap();
    assert_eq!(second.status, AppInviteStatus::UsedUp);
    assert_eq!(rows().await, (before.0 + 1, before.1 + 1));
}
