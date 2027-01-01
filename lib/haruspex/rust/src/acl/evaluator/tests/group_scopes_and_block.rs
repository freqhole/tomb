//! runs `fixtures/access/group-scopes-and-block.json` against real SQLite
//! grant and group stores.

use std::collections::HashMap;

use serde::Deserialize;

use super::*;
use crate::acl::{ActionScopes, Subject};
use crate::social::{Scope, ScopedVerb};

#[derive(Deserialize)]
struct Fixture {
    actions: ActionScopes,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
struct Case {
    name: String,
    groups: Vec<GroupSeed>,
    grants: Vec<GrantSeed>,
    steps: Vec<Step>,
}

#[derive(Deserialize)]
struct GroupSeed {
    name: String,
    resource: Option<Resource>,
    scopes: Vec<String>,
    members: Vec<String>,
}

#[derive(Deserialize)]
struct GrantSeed {
    subject: String,
    resource: Resource,
    role: Role,
    #[serde(default)]
    expires_at: Option<i64>,
    #[serde(default)]
    removed_at: Option<i64>,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Step {
    Expect {
        identity: String,
        resource: Resource,
        #[serde(default)]
        ancestors: Vec<Resource>,
        #[serde(default)]
        resolver: Option<Role>,
        #[serde(default = "default_now")]
        now: i64,
        role: Option<Role>,
        scopes: Vec<String>,
    },
    ExpectBlob {
        identity: String,
        docs: Vec<Resource>,
        role: Option<Role>,
    },
    RemoveMember {
        group: String,
        identity: String,
    },
    Grant(GrantSeed),
}

fn default_now() -> i64 {
    500
}

struct Run {
    eval: AclEvaluator,
    pool: SqlitePool,
    identities: HashMap<String, Uuid>,
    groups: HashMap<String, Uuid>,
}

impl Run {
    async fn identity(&mut self, name: &str) -> Uuid {
        if let Some(id) = self.identities.get(name) {
            return *id;
        }
        let id = seed_identity(&self.pool).await;
        self.identities.insert(name.to_string(), id);
        id
    }

    async fn subject(&mut self, name: &str) -> Subject {
        match name {
            "everyone" => Subject::Everyone,
            _ => match name.strip_prefix("group:") {
                Some(group) => Subject::Group {
                    group_id: self.groups[group],
                },
                None => Subject::Identity {
                    identity_id: self.identity(name).await,
                },
            },
        }
    }

    async fn grant(&mut self, seed: GrantSeed) {
        let subject = self.subject(&seed.subject).await;
        self.eval
            .grants
            .grant(RoleGrant {
                expires_at: seed.expires_at,
                removed_at: seed.removed_at,
                ..grant(subject, seed.resource, seed.role)
            })
            .await
            .unwrap();
    }
}

fn declared(actions: &ActionScopes, names: &[String]) -> Vec<ScopedVerb> {
    names
        .iter()
        .map(|name| {
            actions
                .iter()
                .find(|action| action.scope.scope == Scope::action(name.as_str()))
                .unwrap_or_else(|| panic!("{name} is not a declared action"))
                .scope
                .clone()
        })
        .collect()
}

#[tokio::test]
async fn group_scopes_and_block_fixture() {
    let fixture: Fixture = serde_json::from_str(include_str!(
        "../../../../fixtures/access/group-scopes-and-block.json"
    ))
    .unwrap();
    let actions = &fixture.actions;
    for case in fixture.cases {
        let (eval, pool) = evaluator().await;
        let mut run = Run {
            eval,
            pool,
            identities: HashMap::new(),
            groups: HashMap::new(),
        };
        for seed in case.groups {
            let group = run
                .eval
                .groups
                .create_group(Group {
                    name: seed.name.clone(),
                    resource: seed.resource,
                    scopes: declared(actions, &seed.scopes),
                    ..editors()
                })
                .await
                .unwrap();
            for member in &seed.members {
                let identity_id = run.identity(member).await;
                run.eval
                    .groups
                    .add_member(group.id, identity_id, 100)
                    .await
                    .unwrap();
            }
            run.groups.insert(seed.name, group.id);
        }
        for seed in case.grants {
            run.grant(seed).await;
        }
        for (index, step) in case.steps.into_iter().enumerate() {
            let at = format!("{} (step {index})", case.name);
            match step {
                Step::Expect {
                    identity,
                    resource,
                    ancestors,
                    resolver,
                    now,
                    role,
                    scopes,
                } => {
                    let identity_id = run.identity(&identity).await;
                    let resolver = resolver.map(|role| FixedResolver { role: Some(role) });
                    let resolver = resolver.as_ref().map(|r| r as &dyn RoleResolver);
                    let access = run
                        .eval
                        .effective_access(
                            identity_id,
                            &resource,
                            &ancestors,
                            now,
                            resolver,
                            actions,
                        )
                        .await
                        .unwrap();
                    let role_only = run
                        .eval
                        .effective_role(identity_id, &resource, &ancestors, now, resolver)
                        .await
                        .unwrap();
                    assert_eq!(role_only, role, "{at}: effective_role");
                    assert_eq!(access.as_ref().map(|a| a.role), role, "{at}: role");
                    let held = access.map(|a| a.scopes).unwrap_or_default();
                    assert_eq!(held, declared(actions, &scopes), "{at}: scopes");
                }
                Step::ExpectBlob {
                    identity,
                    docs,
                    role,
                } => {
                    let identity_id = run.identity(&identity).await;
                    let docs: Vec<_> = docs.into_iter().map(|doc| (doc, Vec::new())).collect();
                    let found = run
                        .eval
                        .effective_blob_role(identity_id, &docs, default_now(), None)
                        .await
                        .unwrap();
                    assert_eq!(found, role, "{at}: blob role");
                }
                Step::RemoveMember { group, identity } => {
                    let identity_id = run.identity(&identity).await;
                    run.eval
                        .groups
                        .remove_member(run.groups[&group], identity_id)
                        .await
                        .unwrap();
                }
                Step::Grant(seed) => run.grant(seed).await,
            }
        }
    }
}

/// every combination of the paths that can raise a role, with and without
/// declared scopes from defaults and access groups: a blocked identity ends
/// with no role and no scope on that resource.
#[tokio::test]
async fn a_blocked_identity_never_gets_scopes_from_any_path() {
    let fixture: Fixture = serde_json::from_str(include_str!(
        "../../../../fixtures/access/group-scopes-and-block.json"
    ))
    .unwrap();
    let actions = &fixture.actions;
    let wall = Resource {
        kind: "app".to_string(),
        id: "wall".to_string(),
    };
    let walls = Resource {
        kind: "collection".to_string(),
        id: "walls".to_string(),
    };
    for paths in 0u8..32 {
        let (eval, pool) = evaluator().await;
        let blocked = seed_identity(&pool).await;
        let on = |bit: u8| paths & (1 << bit) != 0;
        let legacy = eval.groups.create_group(editors()).await.unwrap();
        eval.groups
            .add_member(legacy.id, blocked, 100)
            .await
            .unwrap();
        let sharers = eval
            .groups
            .create_group(Group {
                name: "sharers".to_string(),
                resource: Some(wall.clone()),
                scopes: declared(actions, &["wall:share".to_string()]),
                ..editors()
            })
            .await
            .unwrap();
        eval.groups
            .add_member(sharers.id, blocked, 100)
            .await
            .unwrap();
        let mut allows = Vec::new();
        if on(0) {
            allows.push(grant(Subject::Everyone, wall.clone(), Role::Viewer));
        }
        if on(1) {
            allows.push(grant(
                Subject::Group {
                    group_id: legacy.id,
                },
                wall.clone(),
                Role::Admin,
            ));
        }
        if on(2) {
            allows.push(grant(
                Subject::Identity {
                    identity_id: blocked,
                },
                walls.clone(),
                Role::Admin,
            ));
        }
        for allow in allows {
            eval.grants.grant(allow).await.unwrap();
        }
        eval.grants
            .grant(RoleGrant {
                removed_at: on(4).then_some(400),
                ..grant(
                    Subject::Identity {
                        identity_id: blocked,
                    },
                    wall.clone(),
                    if on(4) { Role::Admin } else { Role::Blocked },
                )
            })
            .await
            .unwrap();
        let resolver = FixedResolver {
            role: Some(Role::Admin),
        };
        let resolver = on(3).then_some(&resolver as &dyn RoleResolver);

        let access = eval
            .effective_access(
                blocked,
                &wall,
                std::slice::from_ref(&walls),
                500,
                resolver,
                actions,
            )
            .await
            .unwrap();
        assert_eq!(access, None, "paths {paths:05b}");
        let groups = eval.groups.access_groups_for(blocked, &wall).await.unwrap();
        assert_eq!(groups.len(), 1, "the block leaves membership alone");
        assert!(
            effective_scopes(Some(Role::Blocked), actions, &groups, &wall).is_empty(),
            "paths {paths:05b}: a blocked role holds no scope"
        );
    }
}
