use std::{collections::HashMap, sync::Arc};

use tokio::sync::{Mutex, MutexGuard};

use crate::{
    account::sqlite::SqliteAccountStore,
    api::knocks::{KnockEvents, KnockRequest},
    identity::Ed25519Signer,
    invite::{sqlite::SqliteInviteStore, InviteCode, InviteCodeType, InviteStore},
    knock::{sqlite::SqliteKnockStore, MemoryStrongAuthorizer},
    testing::peer::ManualClock,
};

use super::*;

struct Events;
impl KnockEvents for Events {
    fn created(&self, _: &KnockRequest) {}
    fn accepted(&self, _: &KnockRequest) {}
}

struct Host {
    resource: AdminResource,
    members: HashMap<PeerKey, Uuid>,
    accounts: SqliteAccountStore,
    invites: SqliteInviteStore,
    knocks: SqliteKnockStore,
    strong: MemoryStrongAuthorizer,
    lock: Mutex<()>,
}

struct Lease<'a> {
    host: &'a Host,
    _lock: MutexGuard<'a, ()>,
    identity: PeerKey,
    account: Uuid,
}

#[async_trait]
impl LocalAdminSession for Lease<'_> {
    fn identity(&self) -> &PeerKey {
        &self.identity
    }
    fn account_id(&self) -> Uuid {
        self.account
    }
    async fn role_of(&self, identity: &PeerKey) -> Result<Option<Role>, AdminError> {
        assert_eq!(identity, &self.identity);
        use crate::account::AccountStore;
        Ok(self
            .host
            .accounts
            .get(self.account)
            .await
            .unwrap()
            .filter(|account| account.deleted_at.is_none())
            .map(|account| account.role))
    }
    fn accounts(&self) -> &dyn ManagedAccountStore {
        &self.host.accounts
    }
    fn invites(&self) -> &dyn ManagedInviteStore {
        &self.host.invites
    }
    fn knocks(&self) -> KnockApi<'_, dyn AdminKnockStore + '_> {
        KnockApi {
            knocks: &self.host.knocks,
            default_role: Role::Member,
            events: &Events,
            retry_after_seconds: 1,
        }
    }
    fn new_invite_codes(&self, word_count: usize, count: u32) -> Result<Vec<String>, AdminError> {
        Ok((0..count)
            .map(|index| format!("generated-{word_count}-{index}"))
            .collect())
    }
    fn strong_authorizer(&self) -> Option<&dyn StrongAuthorizer> {
        Some(&self.host.strong)
    }
}

#[async_trait]
impl LocalAdminAuthority for Host {
    async fn acquire(
        &self,
        resource: &AdminResource,
        actor: &PeerKey,
    ) -> Result<Option<Box<dyn LocalAdminSession + '_>>, AdminError> {
        if resource != &self.resource {
            return Ok(None);
        }
        let Some(&account) = self.members.get(actor) else {
            return Ok(None);
        };
        Ok(Some(Box::new(Lease {
            host: self,
            _lock: self.lock.lock().await,
            identity: actor.clone(),
            account,
        })))
    }
}

fn key(index: u8) -> PeerKey {
    Ed25519Signer::from_seed(&[index; 32]).key().clone()
}

fn fixture(source: &str) -> Value {
    serde_json::from_str(source).unwrap()
}

fn assert_reason(actual: AdminError, expected: &Value) {
    assert_eq!(serde_json::to_value(actual).unwrap(), *expected);
}

struct World {
    host: Arc<Host>,
    keys: HashMap<String, PeerKey>,
}

impl World {
    async fn new(scenario: &Value) -> Self {
        let pool = crate::sqlite::test_pool().await;
        let accounts = SqliteAccountStore::new(pool.clone());
        let resource: AdminResource = serde_json::from_value(scenario["resource"].clone()).unwrap();
        let mut strong = Vec::new();
        let mut members = HashMap::new();
        let mut keys = HashMap::new();
        for (index, row) in scenario["members"].as_array().unwrap().iter().enumerate() {
            let name = row["id"].as_str().unwrap();
            let role: Role = serde_json::from_value(row["role"].clone()).unwrap();
            let key = key(index as u8);
            let account = if role == Role::Root {
                accounts.bootstrap_root(name, 1).await.unwrap()
            } else {
                accounts.create_account(name, role, 1).await.unwrap()
            };
            if name == "agnes" {
                let other_admin = key_for_nancy();
                strong.push((
                    other_admin.canonical_text().unwrap(),
                    serde_json::json!([
                        "peer.admin",
                        resource.kind,
                        resource.id,
                        "member",
                        "change-role",
                        crate::api::wire_id(account.id),
                        "member"
                    ])
                    .to_string(),
                ));
            }
            keys.insert(name.to_string(), key.clone());
            members.insert(key, account.id);
        }
        let host = Arc::new(Host {
            resource,
            members,
            accounts,
            invites: SqliteInviteStore::new(pool.clone()),
            knocks: SqliteKnockStore::new(pool),
            strong: MemoryStrongAuthorizer::new(strong),
            lock: Mutex::new(()),
        });
        Self { host, keys }
    }

    fn id(&self, name: &str) -> String {
        crate::api::wire_id(self.host.members[&self.keys[name]])
    }

    async fn open(&self, key: PeerKey, resource: AdminResource) -> Result<PeerAdmin, AdminError> {
        let clock = ManualClock::new(crate::social::UnixMillis::new(2000).unwrap());
        PeerAdmin::open(self.host.clone(), key, Arc::new(clock), resource).await
    }

    async fn admin(&self, name: &str) -> PeerAdmin {
        self.open(self.keys[name].clone(), self.host.resource.clone())
            .await
            .unwrap()
    }
}

fn key_for_nancy() -> PeerKey {
    key(1)
}

#[tokio::test]
async fn admin_member_authority() {
    let scenario = fixture(include_str!(
        "../../../fixtures/scenarios/admin/member-authority.json"
    ));
    let expected = &scenario["expected"];
    let world = World::new(&scenario).await;
    let agnes = world.admin("agnes").await;
    let nancy = world.admin("nancy").await;
    for actor in [key(99), world.keys["sluggo"].clone()] {
        assert_reason(
            world
                .open(actor, world.host.resource.clone())
                .await
                .err()
                .unwrap(),
            &expected["outsider"],
        );
    }
    for wrong in [
        AdminResource {
            kind: AdminResourceKind::App,
            id: world.host.resource.id.clone(),
        },
        AdminResource {
            kind: AdminResourceKind::Hub,
            id: "another-host".into(),
        },
    ] {
        assert_reason(
            world
                .open(world.keys["agnes"].clone(), wrong)
                .await
                .err()
                .unwrap(),
            &expected["outsider"],
        );
    }
    let proof = StrongAssertion {
        proof: "test".into(),
    };
    assert_reason(
        agnes
            .change_member_role(&world.id("fritzi"), Role::Admin, Some(&proof))
            .await
            .unwrap_err(),
        &expected["forgedProof"],
    );
    assert_reason(
        agnes
            .change_member_role(&world.id("sluggo"), Role::Root, None)
            .await
            .unwrap_err(),
        &expected["rootChange"],
    );
    assert_reason(
        agnes
            .remove_member(&world.id("root"), None)
            .await
            .unwrap_err(),
        &expected["rootRemoval"],
    );
    nancy
        .change_member_role(&world.id("agnes"), Role::Member, Some(&proof))
        .await
        .unwrap();
    assert_reason(
        agnes.list_members(Default::default()).await.unwrap_err(),
        &expected["retainedHandle"],
    );
    assert_reason(
        nancy
            .remove_member(&world.id("nancy"), Some(&proof))
            .await
            .unwrap_err(),
        &expected["finalAdminRemoval"],
    );
    assert_reason(
        nancy
            .change_member_role(&world.id("nancy"), Role::Viewer, Some(&proof))
            .await
            .unwrap_err(),
        &expected["finalAdminRemoval"],
    );
    let sluggo = world.id("sluggo");
    nancy.remove_member(&sluggo, None).await.unwrap();
    assert!(nancy
        .list_members(Default::default())
        .await
        .unwrap()
        .iter()
        .all(|row| row.id != sluggo));
    let page = AdminMemberListOptions {
        include_removed: true,
        ..Default::default()
    };
    assert!(nancy
        .list_members(page)
        .await
        .unwrap()
        .iter()
        .any(|row| row.id == sluggo && row.status == AdminMemberStatus::Removed));
    nancy.restore_member(&sluggo, None).await.unwrap();
    assert!(nancy
        .list_members(Default::default())
        .await
        .unwrap()
        .iter()
        .any(|row| row.id == sluggo));
}

#[tokio::test]
async fn admin_requests_and_invites() {
    let scenario = fixture(include_str!(
        "../../../fixtures/scenarios/admin/requests-and-invites.json"
    ));
    let expected = &scenario["expected"];
    let world = World::new(&scenario).await;
    let admin = world.admin("agnes").await;
    let mut ids = HashMap::new();
    for row in scenario["requests"].as_array().unwrap() {
        let name = row["id"].as_str().unwrap();
        let (knock, _) = world
            .host
            .knocks
            .submit(name, name, "", row["createdAt"].as_i64().unwrap() / 1000)
            .await
            .unwrap();
        if row["status"] == "rejected" {
            world
                .host
                .knocks
                .reject(knock.id, &world.id("agnes"), 2)
                .await
                .unwrap();
        }
        ids.insert(name, knock.id.to_string());
    }
    let unrelated = world
        .host
        .knocks
        .create_knock(
            "unrelated",
            crate::knock::KnockDirection::Inbound,
            crate::knock::KnockScope::Browse,
            String::new(),
            1,
            None,
        )
        .await
        .unwrap();
    assert_eq!(
        admin
            .decide_request(&unrelated.id.to_string(), AdminRequestDecision::Deny, None)
            .await,
        Err(AdminError::NotFound)
    );
    for row in scenario["invites"].as_array().unwrap() {
        let kind: InviteCodeType = serde_json::from_value(row["type"].clone()).unwrap();
        world
            .host
            .invites
            .create_invite(InviteCode {
                id: Uuid::new_v4(),
                code: row["code"].as_str().unwrap().into(),
                code_type: kind,
                grants_role: Role::Member,
                link_for_user_id: (kind == InviteCodeType::AccountLink)
                    .then(|| world.host.members[&world.keys["agnes"]]),
                link_expires_at: row["expiresAt"].as_i64().map(|ms| ms / 1000),
                created_at: 1,
                used_at: None,
                used_by: None,
                is_active: true,
                max_uses: 1,
                use_count: 0,
            })
            .await
            .unwrap();
    }
    let target = &ids["candidate"];
    assert_reason(
        admin
            .decide_request(target, AdminRequestDecision::Ignore, None)
            .await
            .unwrap_err(),
        &expected["persistentIgnore"],
    );
    let accept = AdminRequestDecision::Accept {
        role: Role::Member,
        expires_at: Some(3000),
    };
    assert_reason(
        admin
            .decide_request(target, accept, None)
            .await
            .unwrap_err(),
        &expected["grantExpiry"],
    );
    let filter = AdminRequestFilter {
        created_before: expected["bulkBefore"].as_i64(),
        ..Default::default()
    };
    assert_reason(
        admin
            .decide_requests(
                filter,
                AdminRequestDecision::Accept {
                    role: Role::Admin,
                    expires_at: None,
                },
            )
            .await
            .unwrap_err(),
        &expected["adminInvite"],
    );
    let results = admin
        .decide_requests(filter, AdminRequestDecision::Deny)
        .await
        .unwrap();
    let expected_ids: Vec<_> = expected["bulkRequests"]
        .as_array()
        .unwrap()
        .iter()
        .map(|name| ids[name.as_str().unwrap()].clone())
        .collect();
    assert_eq!(
        results
            .iter()
            .filter(|result| result.ok)
            .map(|result| result.id.clone())
            .collect::<Vec<_>>(),
        expected_ids
    );
    assert_eq!(
        admin.list_requests(false).await.unwrap()[0].id,
        ids["later"]
    );
    admin
        .decide_request(
            &ids["later"],
            AdminRequestDecision::Accept {
                role: Role::Viewer,
                expires_at: None,
            },
            None,
        )
        .await
        .unwrap();
    assert!(admin.list_requests(false).await.unwrap().is_empty());
    assert!(admin
        .list_members(Default::default())
        .await
        .unwrap()
        .iter()
        .any(|row| row.name == "later" && row.role == Role::Viewer));
    for (active, field) in [(false, "visibleInvites"), (true, "activeInvites")] {
        let mut codes: Vec<_> = admin
            .list_invites(active)
            .await
            .unwrap()
            .into_iter()
            .map(|row| row.code)
            .collect();
        let mut expected_codes: Vec<String> =
            serde_json::from_value(expected[field].clone()).unwrap();
        codes.sort();
        expected_codes.sort();
        assert_eq!(codes, expected_codes);
    }
    assert_eq!(
        admin.revoke_invite("private-account-link").await,
        Err(AdminError::NotFound)
    );
    assert_eq!(
        admin.share_invite_text("already-expired").await,
        Err(AdminError::NotFound)
    );
    let mut options = AdminInviteOptions {
        role: Role::Admin,
        count: Some(2),
        word_count: Some(4),
        expires_hours: Some(2),
    };
    assert_reason(
        admin.generate_invites(options, None).await.unwrap_err(),
        &expected["adminInvite"],
    );
    options.role = Role::Viewer;
    let created = admin.generate_invites(options, None).await.unwrap();
    assert_eq!(created, ["generated-4-0", "generated-4-1"]);
    let code = &created[0];
    assert_eq!(&admin.share_invite_text(code).await.unwrap(), code);
    assert_eq!(
        admin.change_invite_role(code, Role::Admin, None).await,
        Err(AdminError::StrongRequired)
    );
    admin
        .change_invite_role(code, Role::Member, None)
        .await
        .unwrap();
    admin.revoke_invite(code).await.unwrap();
    assert_eq!(
        admin.share_invite_text(code).await,
        Err(AdminError::NotFound)
    );
}
