//! app-resource invites: the admin session and the inbound inspect and redeem
//! path, against the sqlite authority a host binds to its peers.

use std::{collections::HashMap, sync::Arc, time::Duration};

use serde_json::json;
use sqlx::SqlitePool;

use crate::{
    acl::{
        sqlite::SqliteGrantStore, GrantStore, Resource, ResourceHost, ResourcePolicy, RoleGrant,
        Subject,
    },
    identity::{sqlite::SqliteIdentityStore, DeviceNode, Ed25519Signer, Identity, IdentityStore},
    invite::{
        sqlite::SqliteInviteStore, AppInviteStatus, InviteCode, InviteCodeType,
        InviteManagementError, InviteStore, ManagedInviteStore, NewResourceInvite,
    },
    knock::{sqlite::SqliteKnockStore, KnockDirection, KnockScope, KnockStatus, KnockStore},
    peer::{Clock, PeerCore, PeerOptions, Transport},
    protocol::{CoreMessage, FriendzMessage, InviteOp},
    social::{MemorySocialStore, SenderProfile, UnixMillis},
    sqlite::admin::SqliteAdminAuthority,
    testing::peer::{LoopbackNetwork, ManualClock, SeqIds},
};

use super::*;

struct Events;
impl crate::api::knocks::KnockEvents for Events {
    fn created(&self, _: &crate::api::knocks::KnockRequest) {}
    fn accepted(&self, _: &crate::api::knocks::KnockRequest) {}
}

/// agnes admins `wall` and hosts the peer invitees dial; nancy admins
/// `other` only; sluggo is a member of `wall`; fritzi and zelda are strangers
/// with registered identities; blocky is blocked and remy removed on `wall`.
const PEOPLE: [(&str, Option<(&str, Role)>); 7] = [
    ("agnes", Some(("wall", Role::Admin))),
    ("nancy", Some(("other", Role::Admin))),
    ("sluggo", Some(("wall", Role::Member))),
    ("fritzi", None),
    ("zelda", None),
    ("blocky", Some(("wall", Role::Blocked))),
    ("remy", Some(("wall", Role::Viewer))),
];

struct Setup {
    pool: SqlitePool,
    net: LoopbackNetwork,
    clock: Arc<ManualClock>,
    authority: Arc<SqliteAdminAuthority>,
    people: HashMap<&'static str, (Arc<Ed25519Signer>, Uuid)>,
    host: Option<PeerCore>,
    host_store: Arc<MemorySocialStore>,
}

fn wall() -> AdminResource {
    AdminResource {
        kind: AdminResourceKind::App,
        id: "wall".into(),
    }
}

fn other() -> AdminResource {
    AdminResource {
        kind: AdminResourceKind::App,
        id: "other".into(),
    }
}

fn options(role: Role) -> AdminInviteOptions {
    AdminInviteOptions {
        role,
        count: None,
        word_count: None,
        expires_hours: None,
        uses: None,
        recipient: None,
    }
}

async fn admin_call(
    bridge: &crate::peer::PeerBridge,
    resource: &str,
    request: serde_json::Value,
) -> serde_json::Value {
    bridge
        .handle(json!({
            "method": "admin",
            "params": { "resource": { "kind": "app", "id": resource }, "request": request },
        }))
        .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AdminScenario {
    name: String,
    options: serde_json::Value,
    bound: bool,
    max_uses: i64,
    change_to: Role,
}

#[tokio::test]
async fn admin_invite_bridge_shared_scenarios() {
    use crate::{
        inbox::AppRelay,
        peer::{AppRegistration, PeerBridge},
    };

    let setup = Setup::new().await;
    let mut app = AppRegistration::new("wall", "the wall");
    app.relay = Some(AppRelay::new(setup.key("zelda")));
    setup.host().apps().register(app).await.unwrap();
    let bridge = PeerBridge::new(setup.peer("agnes"));
    let other_admin = PeerBridge::new(setup.peer("nancy"));
    let member = PeerBridge::new(setup.peer("sluggo"));
    let scenarios: Vec<AdminScenario> =
        serde_json::from_str(include_str!("../../../fixtures/invites/admin.json")).unwrap();
    for scenario in scenarios {
        let recipient = setup.key("fritzi").canonical_text().unwrap();
        let expires_hours = scenario.options["expiresHours"].as_i64();
        let original_role = scenario.options["role"].clone();
        let mut options = scenario.options;
        if scenario.bound {
            options["recipient"] = json!(recipient);
        }
        let generate = json!({"kind": "generate_invites", "options": options});
        let generated = admin_call(&bridge, "wall", generate.clone()).await;
        assert_eq!(generated["ok"], true, "{}", scenario.name);
        let code = generated["value"][0].as_str().unwrap();
        let list = json!({"kind": "list_invites"});
        let payload = json!({"kind": "invite_payload", "code": code});
        let change =
            json!({"kind": "change_invite_role", "code": code, "role": scenario.change_to});
        let revoke = json!({"kind": "revoke_invite", "code": code});
        for caller in [&other_admin, &member] {
            for request in [&generate, &list, &payload, &change, &revoke] {
                assert_eq!(
                    admin_call(caller, "wall", request.clone()).await["error"]["code"],
                    "not_admin"
                );
            }
        }
        for request in [&payload, &change, &revoke] {
            assert_eq!(
                admin_call(&other_admin, "other", request.clone()).await["error"]["code"],
                "not_found"
            );
        }
        let listed = admin_call(&bridge, "wall", list.clone()).await;
        let row = listed["value"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["code"] == code)
            .unwrap();
        assert_eq!(row["status"], "available");
        assert_eq!(row["role"], original_role);
        assert_eq!(row["uses"], 0);
        assert_eq!(row["maxUses"], scenario.max_uses);
        assert_eq!(
            row["recipient"].as_str(),
            scenario.bound.then_some(recipient.as_str())
        );
        assert_eq!(
            row["expiresAt"].as_i64(),
            expires_hours.map(|n| (setup.now() + n * 3600) * 1000)
        );
        assert_eq!(
            admin_call(&bridge, "wall", payload.clone()).await["value"],
            json!({
                "kind": "invite", "nodeId": setup.key("agnes"), "resourceId": "wall",
                "code": code, "title": "the wall", "relayHints": [setup.key("zelda")],
                "inviter": { "name": "agnes", "key": setup.key("agnes") },
            }),
        );
        assert_eq!(admin_call(&bridge, "wall", change).await["ok"], true);
        assert_eq!(admin_call(&bridge, "wall", revoke).await["ok"], true);
        let listed = admin_call(&bridge, "wall", list).await;
        let row = listed["value"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["code"] == code)
            .unwrap();
        assert_eq!(row["status"], "revoked");
        assert_eq!(row["role"], json!(scenario.change_to));
        assert_eq!(
            admin_call(&bridge, "wall", payload).await["error"]["code"],
            "not_found"
        );
    }
}

#[tokio::test]
async fn admin_projects_knock_trust_and_only_discloses_administered_apps() {
    use crate::{
        friend::{FriendDirection, FriendEdge, FriendStatus},
        peer::PeerBridge,
        social::{DeltaOperation, SocialDelta, SocialRecord, SocialStore},
    };

    let setup = Setup::new().await;
    let mut tx = setup.host_store.begin().await.unwrap();
    tx.apply(SocialDelta {
        operations: vec![DeltaOperation::Upsert {
            record: SocialRecord::FriendEdge(FriendEdge::new(
                "trust-friend",
                Some(setup.key("sluggo")),
                None,
                FriendStatus::Accepted,
                FriendDirection::Inbound,
                1,
            )),
        }],
        ..SocialDelta::default()
    })
    .await
    .unwrap();
    tx.commit().await.unwrap();

    let grants = SqliteGrantStore::new(setup.pool.clone());
    for (person, app, role) in [
        ("agnes", "shared", Role::Admin),
        ("fritzi", "shared", Role::Viewer),
        ("fritzi", "other", Role::Admin),
        ("zelda", "other", Role::Viewer),
    ] {
        grants
            .grant(RoleGrant {
                subject: Subject::Identity {
                    identity_id: setup.people[person].1,
                },
                resource: Resource::app(app),
                role,
                granted_by: "fixture".into(),
                granted_at: 1,
                expires_at: None,
                removed_at: None,
            })
            .await
            .unwrap();
    }

    let knocks = SqliteKnockStore::new(setup.pool.clone());
    let linked_device = Ed25519Signer::from_seed(&[100; 32])
        .key()
        .canonical_text()
        .unwrap();
    SqliteIdentityStore::new(setup.pool.clone())
        .add_device(DeviceNode {
            identity_id: setup.people["fritzi"].1,
            node_id: linked_device.clone(),
            instance_name: None,
            created_at: 1,
            last_seen_at: 1,
            deleted_at: None,
        })
        .await
        .unwrap();
    let mut expected = Vec::new();
    for (name, app, friend, other_apps, new_identity) in [
        ("sluggo", "wall", true, json!([]), false),
        (
            "fritzi",
            "wall",
            false,
            json!([{"app": "shared", "role": "viewer"}]),
            false,
        ),
        ("zelda", "wall", false, json!([]), true),
        ("zelda", "other", false, json!([]), true),
    ] {
        let identity = setup.key(name);
        let node = if name == "fritzi" {
            linked_device.clone()
        } else {
            identity.canonical_text().unwrap()
        };
        let id = Uuid::new_v4();
        knocks
            .create_knock_with_id(
                id,
                &node,
                KnockDirection::Inbound,
                KnockScope::Resource {
                    resource_id: app.into(),
                    requested_role: Some(Role::Admin),
                },
                "let me in".into(),
                setup.now(),
                0,
                Some(json!({ "app": app, "identity": identity, "trust": { "friend": true } })),
            )
            .await
            .unwrap();
        if app == "wall" {
            expected.push((
                id.to_string(),
                node,
                json!({
                    "requesterIdentity": identity, "friend": friend,
                    "otherApps": other_apps, "newIdentity": new_identity,
                }),
            ));
        }
    }
    let bridge = PeerBridge::new(setup.peer("agnes"));
    let requests = admin_call(&bridge, "wall", json!({"kind": "list_requests"})).await;
    let snapshot = bridge
        .handle(json!({"method": "snapshot", "params": {}}))
        .await;
    for rows in [&requests["value"], &snapshot["value"]["access"]["knocksIn"]] {
        let rows = rows.as_array().unwrap();
        assert_eq!(rows.len(), expected.len());
        for (id, node, trust) in &expected {
            let row = rows.iter().find(|row| row["id"] == *id).unwrap();
            assert_eq!(row["nodeId"], *node);
            assert_eq!(row["trust"], *trust);
        }
    }
    let member = PeerBridge::new(setup.peer("sluggo"));
    let snapshot = member
        .handle(json!({"method": "snapshot", "params": {}}))
        .await;
    assert_eq!(snapshot["value"]["access"]["knocksIn"], json!([]));
}

impl Setup {
    async fn new() -> Self {
        let pool = crate::sqlite::test_pool().await;
        let identities = SqliteIdentityStore::new(pool.clone());
        let grants = SqliteGrantStore::new(pool.clone());
        let net = LoopbackNetwork::default();
        let clock = Arc::new(ManualClock::new(UnixMillis::new(2_000_000).unwrap()));
        let mut people = HashMap::new();
        for (index, (name, grant)) in PEOPLE.into_iter().enumerate() {
            let signer = Arc::new(Ed25519Signer::from_seed(&[index as u8 + 1; 32]));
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
                    node_id: signer.key().canonical_text().unwrap(),
                    instance_name: None,
                    created_at: 1,
                    last_seen_at: 1,
                    deleted_at: None,
                })
                .await
                .unwrap();
            if let Some((app, role)) = grant {
                grants
                    .grant(RoleGrant {
                        subject: Subject::Identity { identity_id: id },
                        resource: Resource::app(app),
                        role,
                        granted_by: "seed".into(),
                        granted_at: 1,
                        expires_at: None,
                        removed_at: (name == "remy").then_some(1),
                    })
                    .await
                    .unwrap();
            }
            people.insert(name, (signer, id));
        }
        let authority = Arc::new(SqliteAdminAuthority::new(
            pool.clone(),
            vec![
                wall(),
                other(),
                AdminResource {
                    kind: AdminResourceKind::App,
                    id: "shared".into(),
                },
            ],
            clock.clone(),
            Arc::new(Events),
            None,
            Vec::new(),
        ));
        for app in ["wall", "other", "shared"] {
            authority
                .admission()
                .set_policy(&Resource::app(app), &ResourcePolicy::default())
                .await
                .unwrap();
        }
        let host_store = Arc::new(MemorySocialStore::new(people["agnes"].0.key().clone()).unwrap());
        let mut setup = Self {
            pool,
            net,
            clock,
            authority,
            people,
            host: None,
            host_store,
        };
        setup.host = Some(setup.peer("agnes"));
        setup
    }

    fn host(&self) -> &PeerCore {
        self.host.as_ref().unwrap()
    }

    fn peer(&self, name: &str) -> PeerCore {
        let signer = self.people[name].0.clone();
        let key = signer.key().clone();
        let mut options = PeerOptions::new(
            SenderProfile {
                name: name.into(),
                bio: None,
                avatar: None,
                accent: None,
            },
            if name == "agnes" {
                self.host_store.clone()
            } else {
                Arc::new(MemorySocialStore::new(key.clone()).unwrap())
            },
            Arc::new(self.net.transport_for(key)),
            signer,
            self.clock.clone(),
            Arc::new(SeqIds::new(name)),
        );
        self.authority.bind(&mut options);
        PeerCore::open(options).unwrap()
    }

    fn key(&self, name: &str) -> PeerKey {
        self.people[name].0.key().clone()
    }

    fn now(&self) -> i64 {
        self.clock.now().get() / 1000
    }

    async fn generate(&self, options: AdminInviteOptions) -> String {
        let admin = self.host().admin(wall()).await.unwrap();
        let mut codes = admin.generate_invites(options, None).await.unwrap();
        assert_eq!(codes.len(), 1);
        codes.remove(0)
    }

    async fn row(&self, code: &str) -> InviteCode {
        SqliteInviteStore::new(self.pool.clone())
            .list_for_resource_as(self.people["agnes"].1, &Resource::app("wall"), self.now())
            .await
            .unwrap()
            .into_iter()
            .find(|row| row.code == code)
            .unwrap()
    }

    async fn standing(&self, name: &str) -> Option<RoleGrant> {
        self.authority
            .admission()
            .standing(&Resource::app("wall"), &self.key(name))
            .await
            .unwrap()
    }

    /// an invitee's request over the wire, answered on the same stream.
    async fn ask(
        &self,
        name: &str,
        op: InviteOp,
        resource_id: &str,
        code: &str,
    ) -> (AppInviteStatus, Option<Role>, bool) {
        let reply = self.ask_bytes(name, op, resource_id, code).await;
        let FriendzMessage::Core(CoreMessage::InviteReply {
            request_id,
            status,
            role,
            resource_id: answered,
            bound,
            ..
        }) = serde_json::from_slice(&reply).unwrap()
        else {
            panic!("expected an invite reply");
        };
        assert_eq!(
            (request_id.as_str(), answered.as_str()),
            ("r1", resource_id)
        );
        (status, role, bound)
    }

    async fn ask_bytes(&self, name: &str, op: InviteOp, resource_id: &str, code: &str) -> Vec<u8> {
        let stream = self
            .net
            .transport_for(self.key(name))
            .dial(&self.key("agnes"))
            .await
            .unwrap();
        let request = FriendzMessage::Core(CoreMessage::InviteRequest {
            v: 1,
            request_id: "r1".into(),
            op,
            resource_id: resource_id.into(),
            code: code.into(),
        });
        stream
            .send(serde_json::to_vec(&request).unwrap())
            .await
            .unwrap();
        let reply = tokio::time::timeout(Duration::from_secs(2), stream.next_frame())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        stream.close();
        let raw = String::from_utf8(reply.clone()).unwrap();
        assert!(!raw.contains(code), "a reply must never echo the code");
        reply
    }
}

const UNAVAILABLE: (AppInviteStatus, Option<Role>, bool) =
    (AppInviteStatus::Unavailable, None, false);

#[derive(Clone, Default)]
struct CapturedLogs(Arc<std::sync::Mutex<Vec<u8>>>);

impl std::io::Write for CapturedLogs {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[derive(Deserialize)]
struct ClientScenario {
    name: String,
    state: String,
    steps: Vec<ClientStep>,
}

#[derive(Deserialize)]
struct ClientStep {
    op: String,
    status: String,
    uses: i64,
    receipts: i64,
}

#[tokio::test]
async fn invite_client_shared_scenarios() {
    use crate::peer::{InviteInput, PeerBridge};
    let logs = CapturedLogs::default();
    let writer = logs.clone();
    let _logging = tracing::subscriber::set_default(
        tracing_subscriber::fmt()
            .with_ansi(false)
            .with_max_level(tracing::Level::TRACE)
            .with_writer(move || writer.clone())
            .finish(),
    );
    let scenarios: Vec<ClientScenario> =
        serde_json::from_str(include_str!("../../../fixtures/invites/client.json")).unwrap();
    for scenario in scenarios {
        let setup = Setup::new().await;
        let code = setup.generate(options(Role::Viewer)).await;
        match scenario.state.as_str() {
            "used_up" => {
                sqlx::query("UPDATE invite_codez SET use_count = 1 WHERE code = ?")
                    .bind(&code)
                    .execute(&setup.pool)
                    .await
                    .unwrap();
            }
            "expired" => {
                sqlx::query("UPDATE invite_codez SET link_expires_at = ? WHERE code = ?")
                    .bind(setup.now() - 1)
                    .bind(&code)
                    .execute(&setup.pool)
                    .await
                    .unwrap();
            }
            "revoked" => {
                setup
                    .host()
                    .admin(wall())
                    .await
                    .unwrap()
                    .revoke_invite(&code, None)
                    .await
                    .unwrap();
            }
            "wrong_resource" => {
                sqlx::query("UPDATE invite_codez SET resource = 'app:other' WHERE code = ?")
                    .bind(&code)
                    .execute(&setup.pool)
                    .await
                    .unwrap();
            }
            "not_for_you" => {
                sqlx::query("UPDATE invite_codez SET recipient = ? WHERE code = ?")
                    .bind(setup.key("zelda").canonical_text().unwrap())
                    .bind(&code)
                    .execute(&setup.pool)
                    .await
                    .unwrap();
            }
            "unreachable" => setup.net.set_online(&setup.key("agnes"), false),
            _ => {}
        }
        let client = setup.peer(if scenario.state == "blocked" {
            "blocky"
        } else {
            "fritzi"
        });
        let bridge = PeerBridge::new(client);
        for step in scenario.steps {
            let input = InviteInput::new(setup.key("agnes"), "wall".into(), code.clone());
            assert!(!format!("{input:?}").contains(&code));
            let reply = bridge
                .handle(json!({
                    "method": format!("invites_{}", step.op), "params": input,
                }))
                .await;
            assert_eq!(reply["ok"], true, "{}: {reply}", scenario.name);
            assert_eq!(reply["value"]["status"], step.status, "{}", scenario.name);
            if matches!(step.status.as_str(), "available" | "joined") {
                assert_eq!(reply["value"]["role"], "viewer");
            }
            assert!(!reply.to_string().contains(&code));
            let uses: i64 = sqlx::query_scalar("SELECT use_count FROM invite_codez WHERE code = ?")
                .bind(&code)
                .fetch_one(&setup.pool)
                .await
                .unwrap();
            let receipts: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM invite_join_notificationz")
                    .fetch_one(&setup.pool)
                    .await
                    .unwrap();
            assert_eq!(
                (uses, receipts),
                (step.uses, step.receipts),
                "{}",
                scenario.name
            );
            if step.status == "joined" {
                let apps = bridge.handle(json!({"method": "listApps"})).await;
                assert_eq!(apps["value"]["value"][0]["id"], "wall", "{apps}");
                let inbox = setup.host().inbox().list(Default::default()).await.unwrap();
                let joins: Vec<_> = inbox
                    .items
                    .iter()
                    .filter(|row| row.kind == "admin-event")
                    .collect();
                assert_eq!(joins.len(), 1);
                assert_eq!(joins[0].summary.values["name"], "fritzi");
                assert_eq!(joins[0].summary.values["role"], "viewer");
                assert!(!serde_json::to_string(&joins).unwrap().contains(&code));
                let id = joins[0].id.clone();
                setup
                    .host()
                    .inbox()
                    .set_state(&id, crate::peer::InboxEntryState::Read)
                    .await
                    .unwrap();
                assert_eq!(
                    setup
                        .host()
                        .inbox()
                        .list(Default::default())
                        .await
                        .unwrap()
                        .items
                        .iter()
                        .find(|row| row.id == id)
                        .unwrap()
                        .state,
                    crate::peer::InboxEntryState::Read
                );
            }
            assert_eq!(
                bridge.handle(json!({"method": "outboxList"})).await["value"]["items"],
                json!([])
            );
            assert!(!String::from_utf8(logs.0.lock().unwrap().clone())
                .unwrap()
                .contains(&code));
        }
    }
}

#[tokio::test]
async fn invite_notification_is_atomic_private_and_admin_scoped() {
    use crate::peer::InviteInput;
    let setup = Setup::new().await;
    let code = setup.generate(options(Role::Viewer)).await;
    let client = setup.peer("fritzi");
    let input = || InviteInput::new(setup.key("agnes"), "wall".into(), code.clone());
    sqlx::query(
        "CREATE TRIGGER reject_invite_grant BEFORE INSERT ON role_grantz
        BEGIN SELECT RAISE(ABORT, 'fixture rejected grant'); END",
    )
    .execute(&setup.pool)
    .await
    .unwrap();
    assert!(setup
        .authority
        .admission()
        .redeem_invite(
            &Resource::app("wall"),
            &code,
            &setup.key("fritzi"),
            setup.now(),
        )
        .await
        .is_err());
    assert_eq!(setup.row(&code).await.use_count, 0);
    let receipts: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM invite_join_notificationz")
        .fetch_one(&setup.pool)
        .await
        .unwrap();
    assert_eq!(receipts, 0);
    sqlx::query("DROP TRIGGER reject_invite_grant")
        .execute(&setup.pool)
        .await
        .unwrap();
    sqlx::query(
        "CREATE TRIGGER reject_invite_notification BEFORE INSERT ON invite_join_notificationz
        BEGIN SELECT RAISE(ABORT, 'fixture rejected notification'); END",
    )
    .execute(&setup.pool)
    .await
    .unwrap();
    assert!(setup
        .authority
        .admission()
        .redeem_invite(
            &Resource::app("wall"),
            &code,
            &setup.key("fritzi"),
            setup.now(),
        )
        .await
        .is_err());
    assert_eq!(setup.row(&code).await.use_count, 0);
    assert!(setup.standing("fritzi").await.is_none());
    sqlx::query("DROP TRIGGER reject_invite_notification")
        .execute(&setup.pool)
        .await
        .unwrap();
    client.invites().redeem(input()).await.unwrap();
    client.invites().redeem(input()).await.unwrap();
    let host = setup.authority.admission();
    assert!(host
        .invite_join_notifications(&setup.key("nancy"), setup.now())
        .await
        .unwrap()
        .is_empty());
    assert!(host
        .invite_join_notifications(&setup.key("fritzi"), setup.now())
        .await
        .unwrap()
        .is_empty());
    let persisted: String = sqlx::query_scalar(
        "SELECT id || app || redeemer || role || created_at || recipients FROM invite_join_notificationz",
    ).fetch_one(&setup.pool).await.unwrap();
    assert!(!persisted.contains(&code));
    assert_eq!(
        host.invite_join_notifications(&setup.key("agnes"), setup.now())
            .await
            .unwrap()
            .len(),
        1
    );
    assert!(host
        .invite_join_notifications(&setup.key("agnes"), setup.now() + 30 * 86_400)
        .await
        .unwrap()
        .is_empty());
    sqlx::query(
        "UPDATE role_grantz SET removed_at = ? WHERE subject_id = ? AND resource_id = 'wall'",
    )
    .bind(setup.now())
    .bind(setup.people["agnes"].1.to_string())
    .execute(&setup.pool)
    .await
    .unwrap();
    assert!(host
        .invite_join_notifications(&setup.key("agnes"), setup.now())
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn invite_notifications_snapshot_admins_and_bound_retention() {
    let setup = Setup::new().await;
    let grants = SqliteGrantStore::new(setup.pool.clone());
    grants
        .grant(RoleGrant {
            subject: Subject::Identity {
                identity_id: setup.people["nancy"].1,
            },
            resource: Resource::app("wall"),
            role: Role::Admin,
            granted_by: "fixture".into(),
            granted_at: 1,
            expires_at: None,
            removed_at: None,
        })
        .await
        .unwrap();
    sqlx::query(
        "WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 1005)
        INSERT INTO invite_join_notificationz (id, app, redeemer, role, created_at, recipients)
        SELECT 'seed-' || n, 'wall', ?1, 'viewer', ?2, '[]' FROM seq",
    )
    .bind(setup.key("zelda").canonical_text().unwrap())
    .bind(setup.now() - 1)
    .execute(&setup.pool)
    .await
    .unwrap();
    let code = setup.generate(options(Role::Viewer)).await;
    setup.ask("fritzi", InviteOp::Redeem, "wall", &code).await;
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM invite_join_notificationz")
        .fetch_one(&setup.pool)
        .await
        .unwrap();
    assert_eq!(count, 1000);
    let host = setup.authority.admission();
    assert_eq!(
        host.invite_join_notifications(&setup.key("nancy"), setup.now())
            .await
            .unwrap()
            .len(),
        1
    );
    grants
        .grant(RoleGrant {
            subject: Subject::Identity {
                identity_id: setup.people["sluggo"].1,
            },
            resource: Resource::app("wall"),
            role: Role::Admin,
            granted_by: "fixture".into(),
            granted_at: 1,
            expires_at: None,
            removed_at: None,
        })
        .await
        .unwrap();
    assert!(host
        .invite_join_notifications(&setup.key("sluggo"), setup.now())
        .await
        .unwrap()
        .is_empty());
    setup.clock.advance(31 * 86_400_000).unwrap();
    let code = setup.generate(options(Role::Viewer)).await;
    setup.ask("zelda", InviteOp::Redeem, "wall", &code).await;
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM invite_join_notificationz")
        .fetch_one(&setup.pool)
        .await
        .unwrap();
    assert_eq!(count, 1, "old receipts are pruned on redemption");
}

#[tokio::test]
async fn invite_unavailable_reply_bytes_preserve_the_privacy_boundary() {
    let setup = Setup::new().await;
    let code = setup.generate(options(Role::Viewer)).await;
    let mut replies = Vec::new();
    for op in [InviteOp::Inspect, InviteOp::Redeem] {
        replies.push(setup.ask_bytes("blocky", op, "wall", &code).await);
        sqlx::query("UPDATE invite_codez SET recipient = ? WHERE code = ?")
            .bind(setup.key("zelda").canonical_text().unwrap())
            .bind(&code)
            .execute(&setup.pool)
            .await
            .unwrap();
        replies.push(setup.ask_bytes("fritzi", op, "wall", &code).await);
        sqlx::query(
            "UPDATE invite_codez SET recipient = NULL, resource = 'app:other' WHERE code = ?",
        )
        .bind(&code)
        .execute(&setup.pool)
        .await
        .unwrap();
        replies.push(setup.ask_bytes("fritzi", op, "wall", &code).await);
        sqlx::query("UPDATE invite_codez SET resource = 'app:wall' WHERE code = ?")
            .bind(&code)
            .execute(&setup.pool)
            .await
            .unwrap();
    }
    assert!(replies.windows(2).all(|pair| pair[0] == pair[1]));
}

#[tokio::test]
async fn admin_generates_lists_revokes_and_changes_app_invites() {
    let setup = Setup::new().await;
    let admin = setup.host().admin(wall()).await.unwrap();
    let code = setup
        .generate(AdminInviteOptions {
            uses: Some(3),
            expires_hours: Some(2),
            ..options(Role::Viewer)
        })
        .await;
    assert!((16..=128).contains(&code.len()));
    assert!(code
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
    let listed = admin.list_invites(false).await.unwrap();
    let invite = listed.iter().find(|invite| invite.code == code).unwrap();
    assert_eq!(
        serde_json::to_value(invite).unwrap(),
        json!({
            "code": code, "role": "viewer", "active": true,
            "expiresAt": (setup.now() + 7200) * 1000, "uses": 0, "maxUses": 3,
            "resource": "wall", "status": "available",
        })
    );
    assert_eq!(admin.share_invite_text(&code).await.unwrap(), code);

    admin
        .change_invite_role(&code, Role::Member, None)
        .await
        .unwrap();
    assert_eq!(setup.row(&code).await.grants_role, Role::Member);

    let bound = setup
        .generate(AdminInviteOptions {
            recipient: Some(setup.key("fritzi").canonical_text().unwrap()),
            ..options(Role::Member)
        })
        .await;
    let row = setup.row(&bound).await;
    assert_eq!((row.max_uses, row.recipient.is_some()), (1, true));

    admin.revoke_invite(&code, None).await.unwrap();
    let listed = admin.list_invites(false).await.unwrap();
    let revoked = listed.iter().find(|invite| invite.code == code).unwrap();
    assert_eq!(
        (revoked.status, revoked.active),
        (Some(AppInviteStatus::Revoked), false)
    );
    assert!(admin
        .list_invites(true)
        .await
        .unwrap()
        .iter()
        .all(|invite| invite.code != code));

    // a used invite keeps its role.
    let used = setup.generate(options(Role::Viewer)).await;
    setup.ask("fritzi", InviteOp::Redeem, "wall", &used).await;
    assert!(admin
        .change_invite_role(&used, Role::Member, None)
        .await
        .is_err());
    assert_eq!(setup.row(&used).await.grants_role, Role::Viewer);
}

#[tokio::test]
async fn no_path_issues_admin_or_blocked() {
    let setup = Setup::new().await;
    let admin = setup.host().admin(wall()).await.unwrap();
    for role in [Role::Admin, Role::Root, Role::Blocked] {
        assert!(matches!(
            admin.generate_invites(options(role), None).await,
            Err(AdminError::InvalidRole)
        ));
    }
    let code = setup.generate(options(Role::Viewer)).await;
    for role in [Role::Admin, Role::Root, Role::Blocked] {
        assert!(matches!(
            admin.change_invite_role(&code, role, None).await,
            Err(AdminError::InvalidRole)
        ));
    }
    let store = SqliteInviteStore::new(setup.pool.clone());
    for role in [Role::Admin, Role::Blocked] {
        let invite = NewResourceInvite {
            grants_role: role,
            expires_hours: None,
            max_uses: 1,
            recipient: None,
        };
        assert!(store
            .create_for_resource_as(
                setup.people["agnes"].1,
                &Resource::app("wall"),
                &invite,
                &["a-direct-store-code-1234".into()],
                setup.now(),
            )
            .await
            .is_err());
        assert!(store
            .update_role_for_resource_as(
                setup.people["agnes"].1,
                &Resource::app("wall"),
                &code,
                role,
                setup.now(),
            )
            .await
            .is_err());
    }
    // a row written around the store still never grants admin.
    sqlx::query("UPDATE invite_codez SET grants_role = 'admin' WHERE code = ?1")
        .bind(&code)
        .execute(&setup.pool)
        .await
        .unwrap();
    assert_eq!(
        setup.ask("fritzi", InviteOp::Redeem, "wall", &code).await,
        UNAVAILABLE
    );
    assert_eq!(setup.standing("fritzi").await, None);
    assert_eq!(setup.row(&code).await.use_count, 0);
    // word codes are hub only.
    assert!(matches!(
        admin
            .generate_invites(
                AdminInviteOptions {
                    word_count: Some(3),
                    ..options(Role::Viewer)
                },
                None
            )
            .await,
        Err(AdminError::InvalidOptions)
    ));
}

#[tokio::test]
async fn admins_manage_only_their_own_resource() {
    let setup = Setup::new().await;
    let code = setup.generate(options(Role::Viewer)).await;
    let nancy = setup.peer("nancy");
    let theirs = nancy.admin(wall()).await;
    if let Ok(theirs) = theirs {
        assert!(matches!(
            theirs.generate_invites(options(Role::Viewer), None).await,
            Err(AdminError::NotAdmin)
        ));
        assert!(theirs.revoke_invite(&code, None).await.is_err());
    }
    let own = nancy.admin(other()).await.unwrap();
    assert!(matches!(
        own.revoke_invite(&code, None).await,
        Err(AdminError::NotFound)
    ));
    assert!(own
        .change_invite_role(&code, Role::Member, None)
        .await
        .is_err());
    assert!(own
        .list_invites(false)
        .await
        .unwrap()
        .iter()
        .all(|invite| invite.code != code));
    let store = SqliteInviteStore::new(setup.pool.clone());
    assert!(matches!(
        store
            .deactivate_for_resource_as(
                setup.people["nancy"].1,
                &Resource::app("wall"),
                &code,
                setup.now(),
            )
            .await,
        Err(InviteManagementError::NotAuthorized)
    ));
    assert!(setup.row(&code).await.is_active);

    let sluggo = setup.peer("sluggo");
    if let Ok(member) = sluggo.admin(wall()).await {
        assert!(matches!(
            member.generate_invites(options(Role::Viewer), None).await,
            Err(AdminError::NotAdmin)
        ));
        assert!(member.list_invites(false).await.is_err());
    }
    assert!(store
        .create_for_resource_as(
            setup.people["sluggo"].1,
            &Resource::app("wall"),
            &NewResourceInvite {
                grants_role: Role::Viewer,
                expires_hours: None,
                max_uses: 1,
                recipient: None,
            },
            &["a-member-made-code-1234".into()],
            setup.now(),
        )
        .await
        .is_err());
}

#[tokio::test]
async fn inspect_reads_without_changing_anything_and_reports_status() {
    let setup = Setup::new().await;
    let code = setup
        .generate(AdminInviteOptions {
            expires_hours: Some(1),
            ..options(Role::Member)
        })
        .await;
    let before = setup.row(&code).await;
    for _ in 0..2 {
        assert_eq!(
            setup.ask("fritzi", InviteOp::Inspect, "wall", &code).await,
            (AppInviteStatus::Available, Some(Role::Member), false)
        );
    }
    assert_eq!(setup.row(&code).await, before);
    assert_eq!(setup.standing("fritzi").await, None);

    // wrong resource, unknown code: one plain answer.
    assert_eq!(
        setup.ask("fritzi", InviteOp::Inspect, "other", &code).await,
        UNAVAILABLE
    );
    assert_eq!(
        setup
            .ask("zelda", InviteOp::Inspect, "wall", "no-such-code-0000000")
            .await,
        UNAVAILABLE
    );
    assert_eq!(
        setup.ask("zelda", InviteOp::Redeem, "other", &code).await,
        UNAVAILABLE
    );
    assert_eq!(setup.row(&code).await, before);

    let used = setup.generate(options(Role::Viewer)).await;
    setup.ask("fritzi", InviteOp::Redeem, "wall", &used).await;
    assert_eq!(
        setup.ask("zelda", InviteOp::Inspect, "wall", &used).await.0,
        AppInviteStatus::UsedUp
    );
    let revoked = setup.generate(options(Role::Viewer)).await;
    setup
        .host()
        .admin(wall())
        .await
        .unwrap()
        .revoke_invite(&revoked, None)
        .await
        .unwrap();
    assert_eq!(
        setup
            .ask("zelda", InviteOp::Inspect, "wall", &revoked)
            .await
            .0,
        AppInviteStatus::Revoked
    );
    setup.clock.advance(2 * 3_600_000).unwrap();
    assert_eq!(
        setup.ask("zelda", InviteOp::Inspect, "wall", &code).await.0,
        AppInviteStatus::Expired
    );
    assert_eq!(
        setup.ask("zelda", InviteOp::Redeem, "wall", &code).await.0,
        AppInviteStatus::Expired
    );
    assert_eq!(setup.row(&code).await.use_count, 0);
    assert_eq!(setup.standing("zelda").await, None);
    let admin = setup.host().admin(wall()).await.unwrap();
    let rows = admin.list_invites(false).await.unwrap();
    for (code, status) in [
        (&code, AppInviteStatus::Expired),
        (&used, AppInviteStatus::UsedUp),
        (&revoked, AppInviteStatus::Revoked),
    ] {
        let row = rows.iter().find(|row| row.code == *code).unwrap();
        assert_eq!((row.status, row.active), (Some(status), false));
        assert!(matches!(
            admin.invite_payload(code).await,
            Err(AdminError::NotFound)
        ));
    }
}

#[tokio::test]
async fn hub_and_app_invites_stay_apart() {
    let setup = Setup::new().await;
    let app_code = setup.generate(options(Role::Viewer)).await;
    let store = SqliteInviteStore::new(setup.pool.clone());
    let hub_code = "hubcode-hubcode-hubcode";
    store
        .create_invite(InviteCode {
            id: Uuid::new_v4(),
            code: hub_code.into(),
            code_type: InviteCodeType::Invite,
            grants_role: Role::Viewer,
            link_for_user_id: None,
            link_expires_at: None,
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
    assert!(store
        .list_all()
        .await
        .unwrap()
        .iter()
        .all(|row| row.code != app_code));
    assert!(store
        .list_active()
        .await
        .unwrap()
        .iter()
        .all(|row| row.code != app_code));
    assert_eq!(store.find_by_code(&app_code).await.unwrap(), None);
    assert!(matches!(
        store
            .register_with_invite(&app_code, "newcomer", setup.now())
            .await,
        Err(InviteManagementError::InviteNotFound)
    ));
    assert_eq!(setup.row(&app_code).await.use_count, 0);

    assert_eq!(
        setup
            .ask("fritzi", InviteOp::Redeem, "wall", hub_code)
            .await,
        UNAVAILABLE
    );
    let hub_row = store.find_by_code(hub_code).await.unwrap().unwrap();
    assert_eq!((hub_row.use_count, hub_row.is_active), (0, true));
    assert_eq!(setup.standing("fritzi").await, None);
}

#[tokio::test]
async fn redeem_admits_once_and_honors_binding_and_standing() {
    let setup = Setup::new().await;
    let bound = setup
        .generate(AdminInviteOptions {
            recipient: Some(setup.key("fritzi").canonical_text().unwrap()),
            ..options(Role::Member)
        })
        .await;
    assert_eq!(
        setup.ask("zelda", InviteOp::Inspect, "wall", &bound).await,
        UNAVAILABLE
    );
    assert_eq!(
        setup.ask("zelda", InviteOp::Redeem, "wall", &bound).await,
        UNAVAILABLE
    );
    assert_eq!(setup.row(&bound).await.use_count, 0);
    assert_eq!(
        setup.ask("fritzi", InviteOp::Inspect, "wall", &bound).await,
        (AppInviteStatus::Available, Some(Role::Member), true)
    );
    assert_eq!(
        setup.ask("fritzi", InviteOp::Redeem, "wall", &bound).await,
        (AppInviteStatus::Joined, Some(Role::Member), true)
    );
    let grant = setup.standing("fritzi").await.unwrap();
    assert_eq!(grant.role, Role::Member);
    assert!(grant.granted_by.starts_with("invite:"));
    // a lost response retried: same answer, nothing more consumed.
    assert_eq!(
        setup.ask("fritzi", InviteOp::Redeem, "wall", &bound).await,
        (AppInviteStatus::Joined, Some(Role::Member), true)
    );
    assert_eq!(setup.row(&bound).await.use_count, 1);

    let open = setup
        .generate(AdminInviteOptions {
            uses: Some(3),
            ..options(Role::Viewer)
        })
        .await;
    for name in ["blocky", "remy"] {
        assert_eq!(
            setup.ask(name, InviteOp::Redeem, "wall", &open).await,
            UNAVAILABLE
        );
    }
    assert_eq!(setup.standing("blocky").await.unwrap().role, Role::Blocked);
    assert!(setup.standing("remy").await.unwrap().removed_at.is_some());
    // already admitted higher: no use, no lowered role.
    for name in ["sluggo", "fritzi"] {
        assert_eq!(
            setup.ask(name, InviteOp::Redeem, "wall", &open).await,
            (AppInviteStatus::Joined, Some(Role::Member), false)
        );
        assert_eq!(setup.standing(name).await.unwrap().role, Role::Member);
    }
    assert_eq!(setup.row(&open).await.use_count, 0);
    assert_eq!(
        setup.ask("zelda", InviteOp::Redeem, "wall", &open).await,
        (AppInviteStatus::Joined, Some(Role::Viewer), false)
    );
    assert_eq!(
        setup.ask("zelda", InviteOp::Redeem, "wall", &open).await,
        (AppInviteStatus::Joined, Some(Role::Viewer), false)
    );
    let row = setup.row(&open).await;
    assert_eq!((row.use_count, row.used_by), (1, None));
}

#[tokio::test]
async fn one_use_invite_admits_exactly_one_of_two_parallel_redeems() {
    let setup = Setup::new().await;
    let code = setup.generate(options(Role::Viewer)).await;
    let host = setup.authority.admission();
    let wall = Resource::app("wall");
    let (fritzi, zelda) = (setup.key("fritzi"), setup.key("zelda"));
    let now = setup.now();
    let (a, b) = tokio::join!(
        host.redeem_invite(&wall, &code, &fritzi, now),
        host.redeem_invite(&wall, &code, &zelda, now),
    );
    let joined = [&a, &b]
        .iter()
        .filter(|answer| {
            answer
                .as_ref()
                .is_ok_and(|answer| answer.status == AppInviteStatus::Joined)
        })
        .count();
    assert_eq!(joined, 1, "{a:?} {b:?}");
    let grants = [
        setup.standing("fritzi").await,
        setup.standing("zelda").await,
    ];
    assert_eq!(grants.iter().flatten().count(), 1);
    assert_eq!(setup.row(&code).await.use_count, 1);
}

#[tokio::test]
async fn a_failed_grant_write_consumes_nothing() {
    let setup = Setup::new().await;
    let code = setup.generate(options(Role::Viewer)).await;
    sqlx::query(
        "CREATE TRIGGER refuse_grants BEFORE INSERT ON role_grantz
         BEGIN SELECT RAISE(ABORT, 'refused'); END",
    )
    .execute(&setup.pool)
    .await
    .unwrap();
    let before = setup.row(&code).await;
    assert!(setup
        .authority
        .admission()
        .redeem_invite(
            &Resource::app("wall"),
            &code,
            &setup.key("fritzi"),
            setup.now()
        )
        .await
        .is_err());
    assert_eq!(setup.row(&code).await, before);
    assert_eq!(setup.standing("fritzi").await, None);
}

#[tokio::test]
async fn redeem_resolves_the_callers_pending_knock() {
    let setup = Setup::new().await;
    let knocks = SqliteKnockStore::new(setup.pool.clone());
    let fritzi = setup.key("fritzi").canonical_text().unwrap();
    let id = Uuid::new_v4();
    knocks
        .create_knock_with_id(
            id,
            &fritzi,
            KnockDirection::Inbound,
            KnockScope::Resource {
                resource_id: "wall".into(),
                requested_role: Some(Role::Viewer),
            },
            "let me in".into(),
            setup.now(),
            0,
            Some(json!({"app": "wall", "identity": fritzi, "username": "fritzi"})),
        )
        .await
        .unwrap();
    let code = setup.generate(options(Role::Viewer)).await;
    assert_eq!(
        setup.ask("fritzi", InviteOp::Redeem, "wall", &code).await.0,
        AppInviteStatus::Joined
    );
    assert_eq!(
        knocks.get_knock(id).await.unwrap().unwrap().status,
        KnockStatus::Accepted
    );
}

#[tokio::test]
async fn repeated_bad_codes_exhaust_the_callers_budget() {
    let setup = Setup::new().await;
    let code = setup.generate(options(Role::Viewer)).await;
    // five failed answers per caller per minute (access/invites.rs).
    for index in 0..5 {
        let guess = format!("wrong-guess-{index:08}");
        assert_eq!(
            setup.ask("fritzi", InviteOp::Inspect, "wall", &guess).await,
            UNAVAILABLE
        );
    }
    assert_eq!(
        setup.ask("fritzi", InviteOp::Redeem, "wall", &code).await,
        UNAVAILABLE
    );
    assert_eq!(setup.row(&code).await.use_count, 0);
    assert_eq!(setup.standing("fritzi").await, None);
    // another caller is unaffected, and the window passes.
    assert_eq!(
        setup.ask("zelda", InviteOp::Inspect, "wall", &code).await.0,
        AppInviteStatus::Available
    );
    setup.clock.advance(61_000).unwrap();
    assert_eq!(
        setup.ask("fritzi", InviteOp::Redeem, "wall", &code).await.0,
        AppInviteStatus::Joined
    );
}
