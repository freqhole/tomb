use std::{collections::HashMap, sync::Arc};

use tokio::sync::{Mutex, MutexGuard};

use crate::{
    account::sqlite::SqliteAccountStore,
    api::knocks::{KnockEvents, KnockRequest},
    identity::Ed25519Signer,
    invite::{sqlite::SqliteInviteStore, InviteCode, InviteCodeType, InviteStore},
    knock::{sqlite::SqliteKnockStore, MemoryStrongAuthorizer},
    sqlite::admin::SqliteAdminAuthority,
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
    fn resource_kind(&self) -> AdminResourceKind {
        self.host.resource.kind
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
    async fn member(&self, id: Uuid) -> Result<Option<crate::account::Account>, AdminError> {
        use crate::account::AccountStore;
        self.host
            .accounts
            .get(id)
            .await
            .map_err(|_| AdminError::Failed)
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

    async fn open(
        &self,
        key: PeerKey,
        resource: AdminResource,
    ) -> Result<PeerAdmin<'_>, AdminError> {
        let clock = ManualClock::new(crate::social::UnixMillis::new(2000).unwrap());
        PeerAdmin::open(self.host.clone(), key, Arc::new(clock), resource, None).await
    }

    async fn admin(&self, name: &str) -> PeerAdmin<'_> {
        self.open(self.keys[name].clone(), self.host.resource.clone())
            .await
            .unwrap()
    }
}

fn key_for_nancy() -> PeerKey {
    key(1)
}

#[tokio::test]
async fn admin_bridge_app_authority() {
    use crate::{
        account::AccountStore,
        acl::{
            sqlite::SqliteGrantStore, AclEvaluator, GrantStore, Resource, ResourceHost,
            ResourcePolicy, RoleGrant, Subject,
        },
        group::sqlite::SqliteGroupStore,
        identity::{sqlite::SqliteIdentityStore, DeviceNode, Identity, IdentityStore},
        knock::{KnockDirection, KnockScope},
        peer::{PeerBridge, PeerCore, PeerOptions},
        social::{MemorySocialStore, SenderProfile, UnixMillis},
        testing::peer::{LoopbackNetwork, SeqIds},
    };
    use serde_json::json;

    let scenario = fixture(include_str!(
        "../../../fixtures/scenarios/admin/member-authority.json"
    ));
    let requests = fixture(include_str!(
        "../../../fixtures/scenarios/admin/requests-and-invites.json"
    ));
    let resource: AdminResource = serde_json::from_value(scenario["appResource"].clone()).unwrap();
    assert_eq!(requests["app"]["resource"], scenario["appResource"]);
    let hub: AdminResource = serde_json::from_value(scenario["resource"].clone()).unwrap();
    let app = Resource::app(&resource.id);
    let outside = Resource::app("elsewhere");
    let pool = crate::sqlite::test_pool().await;
    let identities = SqliteIdentityStore::new(pool.clone());
    let grants = SqliteGrantStore::new(pool.clone());
    let knocks = Arc::new(SqliteKnockStore::new(pool.clone()));
    let net = LoopbackNetwork::default();
    let clock = Arc::new(ManualClock::new(
        UnixMillis::new(requests["app"]["now"].as_i64().unwrap()).unwrap(),
    ));
    let mut people = HashMap::new();
    for (index, row) in scenario["members"].as_array().unwrap().iter().enumerate() {
        let name = row["id"].as_str().unwrap();
        let role: Role = serde_json::from_value(row["role"].clone()).unwrap();
        if role == Role::Root {
            continue;
        }
        let signer = Arc::new(Ed25519Signer::from_seed(&[index as u8; 32]));
        let key = signer.key().clone();
        let id = Uuid::new_v4();
        identities
            .upsert_identity(Identity {
                id,
                username: Some(name.into()),
                created_at: 1,
                metadata: None,
                deleted_at: None,
            })
            .await
            .unwrap();
        identities
            .add_device(DeviceNode {
                identity_id: id,
                node_id: key.canonical_text().unwrap(),
                instance_name: None,
                created_at: 1,
                last_seen_at: 1,
                deleted_at: None,
            })
            .await
            .unwrap();
        if name != "fritzi" {
            grants
                .grant(RoleGrant {
                    subject: Subject::Identity { identity_id: id },
                    resource: app.clone(),
                    role,
                    granted_by: "seed".into(),
                    granted_at: 1,
                    expires_at: None,
                    removed_at: None,
                })
                .await
                .unwrap();
        }
        people.insert(name, (signer, id));
    }
    let authority = Arc::new(SqliteAdminAuthority::new(
        pool.clone(),
        vec![hub.clone(), resource.clone()],
        clock.clone(),
        Arc::new(Events),
        None,
        Vec::new(),
    ));
    authority
        .admission()
        .set_policy(&app, &ResourcePolicy::default())
        .await
        .unwrap();
    let make_peer = |name: &str| {
        let signer = people[name].0.clone();
        let key = signer.key().clone();
        let mut options = PeerOptions::new(
            SenderProfile {
                name: name.into(),
                bio: None,
                avatar: None,
                accent: None,
            },
            Arc::new(MemorySocialStore::new(key.clone()).unwrap()),
            Arc::new(net.transport_for(key)),
            signer,
            clock.clone(),
            Arc::new(SeqIds::new(name)),
        );
        authority.bind(&mut options);
        PeerCore::open(options).unwrap()
    };
    let agnes = make_peer("agnes");
    let nancy = make_peer("nancy");
    let agnes_admin = agnes.admin(resource.clone()).await.unwrap();
    let nancy_admin = nancy.admin(resource.clone()).await.unwrap();
    let bridge = PeerBridge::new(make_peer("agnes"));
    let outsider = PeerBridge::new(make_peer("sluggo"));
    let call =
        |resource: &AdminResource, request| json!({ "resource": resource, "request": request });
    let expiry = |resource| call(resource, json!({"kind": "request_expiry"}));
    assert_eq!(
        agnes_admin.request_expiry().await,
        Ok(AdminRequestExpiry::Absolute)
    );
    assert_eq!(
        bridge.call("admin", expiry(&resource)).await.unwrap(),
        json!("absolute")
    );
    let wrong = AdminResource {
        kind: AdminResourceKind::App,
        id: outside.id.clone(),
    };
    for (peer, app) in [(&outsider, &resource), (&bridge, &wrong)] {
        assert_eq!(
            peer.call("admin", expiry(app)).await.unwrap_err().code,
            "not_admin"
        );
    }
    assert_eq!(
        bridge
            .call("administeredResources", json!({}))
            .await
            .unwrap(),
        json!([resource])
    );
    assert_eq!(
        outsider
            .call("administeredResources", json!({}))
            .await
            .unwrap(),
        json!([])
    );
    assert_eq!(outsider.call("admin", json!({
        "resource": resource, "request": {"kind": "list_members"}, "actor": people["agnes"].0.key()
    })).await.unwrap_err().code, "bad_request");
    assert_eq!(
        outsider
            .call("admin", call(&resource, json!({"kind": "open"})))
            .await
            .unwrap_err()
            .code,
        "not_admin"
    );
    assert_eq!(
        bridge
            .call("admin", call(&hub, json!({"kind": "open"})))
            .await
            .unwrap_err()
            .code,
        "not_admin"
    );
    let rows = bridge
        .call("admin", call(&resource, json!({"kind": "list_members"})))
        .await
        .unwrap();
    assert_eq!(rows.as_array().unwrap().len(), 3);
    assert!(rows
        .as_array()
        .unwrap()
        .iter()
        .all(|row| row.as_object().unwrap().len() == 4));

    let requester = people["fritzi"].0.key().canonical_text().unwrap();
    let mut knock_ids = HashMap::new();
    for row in requests["app"]["requests"].as_array().unwrap() {
        let name = row["id"].as_str().unwrap();
        let id = Uuid::new_v4();
        knocks
            .create_knock_with_id(
                id,
                &requester,
                KnockDirection::Inbound,
                KnockScope::Resource {
                    resource_id: app.id.clone(),
                    requested_role: Some(Role::Viewer),
                },
                name.into(),
                row["createdAt"].as_i64().unwrap() / 1000,
                0,
                Some(json!({"app": app.id, "identity": requester, "username": name})),
            )
            .await
            .unwrap();
        knock_ids.insert(name, id);
        if name == "candidate" {
            assert!(matches!(
                knocks
                    .accept(
                        id,
                        &crate::knock::AcceptKnock {
                            link_account: None,
                            username: Some("wrong path".into()),
                            role: Role::Viewer
                        },
                        &crate::api::wire_id(people["agnes"].1),
                        2,
                    )
                    .await,
                Err(crate::knock::KnockManagementError::NotFound)
            ));
            let answer = json!({"id": id, "decision": "accept", "options": {"role": "viewer"}});
            assert_eq!(
                bridge.call("access_answer", answer).await.unwrap()["reason"],
                json!("not_found")
            );
            assert_eq!(
                bridge.call("admin", call(&resource, json!({
                    "kind": "decide", "id": id, "decision": {"kind": "accept", "role": "admin"}
                }))).await.unwrap_err().code,
                "strong_required"
            );
            assert_eq!(
                bridge.call("admin", call(&resource, json!({
                    "kind": "decide", "id": id, "decision": {"kind": "accept", "role": "viewer", "expiresAt": requests["app"]["now"]}
                }))).await.unwrap_err().code,
                "invalid_options"
            );
            assert_eq!(
                bridge.call("admin", call(&resource, json!({
                    "kind": "decide", "id": id, "decision": {"kind": "accept", "role": "admin", "expiresAt": requests["app"]["expiresAt"]}
                }))).await.unwrap_err().code,
                "invalid_options"
            );
            let expires_at = requests["app"]["expiresAt"].as_i64().unwrap() + 321;
            bridge.call("admin", call(&resource, json!({
                "kind": "decide", "id": id, "decision": {"kind": "accept", "role": "viewer", "expiresAt": expires_at}
            }))).await.unwrap();
        }
    }
    bridge
        .call(
            "admin",
            call(
                &resource,
                json!({
                    "kind": "decide", "id": knock_ids["ignore"], "decision": {"kind": "ignore"}
                }),
            ),
        )
        .await
        .unwrap();
    assert!(knocks
        .get_knock(knock_ids["ignore"])
        .await
        .unwrap()
        .is_none());
    let fritzi = people["fritzi"].1;
    let roles = grants
        .grants_for(Subject::Identity {
            identity_id: fritzi,
        })
        .await
        .unwrap();
    assert_eq!(roles.len(), 1);
    assert_eq!(roles[0].resource, app);
    assert_eq!(roles[0].expires_at, Some(4));
    assert!(grants.grants_on(outside).await.unwrap().is_empty());
    let target = crate::api::wire_id(fritzi);
    agnes_admin.remove_member(&target, None).await.unwrap();
    assert!(SqliteAccountStore::new(pool.clone())
        .get(fritzi)
        .await
        .unwrap()
        .is_none());
    let member = agnes_admin
        .list_members(AdminMemberListOptions {
            include_removed: true,
            ..Default::default()
        })
        .await
        .unwrap()
        .into_iter()
        .find(|row| row.id == target)
        .unwrap();
    assert_eq!(member.status, AdminMemberStatus::Removed);
    agnes_admin.restore_member(&target, None).await.unwrap();
    let restored = authority
        .admission()
        .standing(&app, people["fritzi"].0.key())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        (restored.removed_at, restored.expires_at),
        (None, roles[0].expires_at)
    );
    let evaluator = AclEvaluator::new(
        Arc::new(SqliteGrantStore::new(pool.clone())),
        Arc::new(SqliteGroupStore::new(pool)),
    );
    for (ms, role) in [(3999, Some(Role::Viewer)), (4000, None)] {
        clock.advance_to(UnixMillis::new(ms).unwrap());
        assert_eq!(
            evaluator
                .effective_role(fritzi, &app, &[], clock.now().get().div_euclid(1000), None)
                .await
                .unwrap(),
            role
        );
    }

    let a = crate::api::wire_id(people["agnes"].1);
    let n = crate::api::wire_id(people["nancy"].1);
    let sluggo = crate::api::wire_id(people["sluggo"].1);
    assert_eq!(
        agnes_admin
            .change_member_role(&sluggo, Role::Root, None)
            .await,
        Err(AdminError::InvalidRole)
    );
    assert_eq!(
        agnes_admin
            .generate_invites(
                serde_json::from_value(json!({"role": "admin"})).unwrap(),
                None
            )
            .await,
        Err(AdminError::InvalidRole)
    );
    agnes_admin
        .change_member_role(&sluggo, Role::Admin, None)
        .await
        .unwrap();
    let sluggo_peer = make_peer("sluggo");
    let sluggo_admin = sluggo_peer.admin(resource.clone()).await.unwrap();
    agnes_admin
        .change_member_role(&sluggo, Role::Member, None)
        .await
        .unwrap();
    assert_eq!(
        sluggo_admin.remove_member(&a, None).await,
        Err(AdminError::NotAdmin)
    );
    agnes_admin
        .change_member_role(&sluggo, Role::Admin, None)
        .await
        .unwrap();
    agnes_admin.remove_member(&sluggo, None).await.unwrap();
    let (left, right) = tokio::join!(
        agnes_admin.change_member_role(&a, Role::Member, None),
        nancy_admin.change_member_role(&n, Role::Member, None),
    );
    assert!(matches!(
        (left, right),
        (Ok(()), Err(AdminError::LastAdmin)) | (Err(AdminError::LastAdmin), Ok(()))
    ));
    let admin_rows: Vec<_> = grants
        .grants_on(app)
        .await
        .unwrap()
        .into_iter()
        .filter(|row| row.role == Role::Admin && row.removed_at.is_none())
        .collect();
    assert_eq!(admin_rows.len(), 1);
    let survivor = if admin_rows[0].subject
        == (Subject::Identity {
            identity_id: people["agnes"].1,
        }) {
        ("agnes", agnes_admin, nancy_admin)
    } else {
        ("nancy", nancy_admin, agnes_admin)
    };
    assert_eq!(
        survivor
            .1
            .remove_member(if survivor.0 == "agnes" { &a } else { &n }, None)
            .await,
        Err(AdminError::LastAdmin)
    );
    assert_eq!(
        survivor.2.list_members(Default::default()).await,
        Err(AdminError::NotAdmin)
    );
    let survivor_bridge = PeerBridge::new(make_peer(survivor.0));
    let list = || call(&resource, json!({"kind": "list_members"}));
    survivor_bridge.call("admin", list()).await.unwrap();
    let mut identity = identities
        .get_identity(people[survivor.0].1)
        .await
        .unwrap()
        .unwrap();
    identity.deleted_at = Some(5);
    identities.upsert_identity(identity.clone()).await.unwrap();
    assert_eq!(
        survivor_bridge
            .call("admin", list())
            .await
            .unwrap_err()
            .code,
        "not_admin"
    );
    assert_eq!(
        survivor_bridge
            .call("administeredResources", json!({}))
            .await
            .unwrap(),
        json!([])
    );
    identity.deleted_at = None;
    identities.upsert_identity(identity).await.unwrap();
    survivor_bridge.call("admin", list()).await.unwrap();
    identities
        .remove_device(&people[survivor.0].0.key().canonical_text().unwrap())
        .await
        .unwrap();
    assert_eq!(
        survivor.1.list_members(Default::default()).await,
        Err(AdminError::NotAdmin)
    );
    assert_eq!(
        survivor_bridge
            .call("admin", call(&resource, json!({"kind": "list_members"})))
            .await
            .unwrap_err()
            .code,
        "not_admin"
    );
}

#[tokio::test]
async fn admin_request_expiry_is_unavailable_on_an_unsupported_app() {
    let mut scenario = fixture(include_str!(
        "../../../fixtures/scenarios/admin/member-authority.json"
    ));
    scenario["resource"] = scenario["appResource"].clone();
    let world = World::new(&scenario).await;
    let admin = world.admin("agnes").await;
    assert_eq!(
        admin.request_expiry().await,
        Err(AdminError::NotImplemented)
    );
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
        nancy
            .remove_member(&world.id("agnes"), Some(&proof))
            .await
            .unwrap_err(),
        &expected["replayedProof"],
    );
    agnes
        .change_member_role(&world.id("sluggo"), Role::Blocked, None)
        .await
        .unwrap();
    assert!(agnes
        .list_members(Default::default())
        .await
        .unwrap()
        .iter()
        .any(|row| {
            row.id == world.id("sluggo")
                && serde_json::to_value(row.role).unwrap() == expected["memberOnlyRole"]
        }));
    agnes
        .change_member_role(&world.id("sluggo"), Role::Member, None)
        .await
        .unwrap();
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
                grants_role: row["role"]
                    .as_str()
                    .and_then(Role::parse)
                    .unwrap_or(Role::Member),
                link_for_user_id: (kind == InviteCodeType::AccountLink)
                    .then(|| world.host.members[&world.keys["agnes"]]),
                link_expires_at: row["expiresAt"].as_i64().map(|ms| ms / 1000),
                created_at: 1,
                used_at: None,
                used_by: None,
                is_active: true,
                max_uses: 1,
                use_count: 0,
                resource: None,
                recipient: None,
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
    let blocked = AdminRequestDecision::Accept {
        role: Role::Blocked,
        expires_at: None,
    };
    assert_eq!(
        admin.decide_request(target, blocked, None).await,
        Err(AdminError::InvalidRole)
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
        admin.revoke_invite("private-account-link", None).await,
        Err(AdminError::NotFound)
    );
    assert_eq!(
        admin.revoke_invite("privileged-invite", None).await,
        Err(AdminError::StrongRequired)
    );
    assert_eq!(
        admin
            .change_invite_role("privileged-invite", Role::Viewer, None)
            .await,
        Err(AdminError::StrongRequired)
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
        uses: None,
        recipient: None,
    };
    assert_reason(
        admin
            .generate_invites(options.clone(), None)
            .await
            .unwrap_err(),
        &expected["adminInvite"],
    );
    options.role = Role::Blocked;
    assert_eq!(
        admin.generate_invites(options.clone(), None).await,
        Err(AdminError::InvalidRole)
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
    admin.revoke_invite(code, None).await.unwrap();
    assert_eq!(
        admin.share_invite_text(code).await,
        Err(AdminError::NotFound)
    );
}
