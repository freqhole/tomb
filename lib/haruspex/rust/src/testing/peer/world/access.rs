use std::{
    collections::{BTreeMap, HashMap},
    sync::Arc,
};

use async_trait::async_trait;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    acl::{
        AdmissionClaim, AdmissionEntry, AdmissionReceipt, Resource, ResourceHost, ResourcePolicy,
        Role, RoleGrant, Subject,
    },
    error::StoreError,
    identity::PeerKey,
    inbox::read_model::InboxCounts,
    knock::{KnockDecision, KnockStatus, KnockStore},
    peer::{AppExtensions, ConsentAccess, KnockAnswerOptions, PeerCore, PeerError},
    protocol::kinds::knock::WireKnockScope,
    record::ExtRegistry,
};

use super::{cast_key, display, match_refusal, CastName, CoreScenarioPeer, Fields};

#[derive(Default)]
struct ResourceState {
    policies: HashMap<Resource, ResourcePolicy>,
    grants: HashMap<(Resource, String), RoleGrant>,
    ledger: HashMap<(String, String, &'static str, String), AdmissionEntry>,
}

pub(super) struct FixtureResourceHost {
    state: tokio::sync::Mutex<ResourceState>,
    knocks: Arc<crate::knock::MemoryKnockStore>,
}

impl FixtureResourceHost {
    pub(super) fn new(
        policies: &BTreeMap<String, ResourcePolicy>,
        blocked: &BTreeMap<String, Vec<CastName>>,
        removed: &BTreeMap<String, Vec<CastName>>,
        knocks: Arc<crate::knock::MemoryKnockStore>,
    ) -> Result<Self, String> {
        let mut grants = HashMap::new();
        for (apps, role, removed_at) in [
            (blocked, Role::Blocked, None),
            (removed, Role::Viewer, Some(0)),
        ] {
            for (app, identities) in apps {
                for identity in identities {
                    let identity = cast_key(identity.identity())
                        .canonical_text()
                        .map_err(|error| error.to_string())?;
                    grants.insert(
                        (Resource::app(app.clone()), identity),
                        RoleGrant {
                            subject: Subject::Identity {
                                identity_id: Uuid::new_v4(),
                            },
                            resource: Resource::app(app.clone()),
                            role,
                            granted_by: "fixture".to_owned(),
                            granted_at: 0,
                            expires_at: None,
                            removed_at,
                        },
                    );
                }
            }
        }
        Ok(Self {
            state: tokio::sync::Mutex::new(ResourceState {
                policies: policies
                    .iter()
                    .map(|(app, policy)| (Resource::app(app.clone()), policy.clone()))
                    .collect(),
                grants,
                ledger: HashMap::new(),
            }),
            knocks,
        })
    }

    pub(super) async fn roles(&self) -> Vec<(Resource, String, Role)> {
        self.state
            .lock()
            .await
            .grants
            .iter()
            .map(|((resource, identity), grant)| (resource.clone(), identity.clone(), grant.role))
            .collect()
    }
}

fn ledger_key(claim: &AdmissionClaim) -> (String, String, &'static str, String) {
    (
        claim.app.clone(),
        claim.applicant.canonical_text().unwrap_or_default(),
        claim.op,
        claim.request_id.clone(),
    )
}

#[async_trait]
impl ResourceHost for FixtureResourceHost {
    async fn admission_entry(
        &self,
        claim: &AdmissionClaim,
    ) -> Result<Option<AdmissionEntry>, StoreError> {
        Ok(self
            .state
            .lock()
            .await
            .ledger
            .get(&ledger_key(claim))
            .cloned())
    }

    async fn record_admission(
        &self,
        claim: &AdmissionClaim,
        outcome: &str,
        _now_ms: i64,
    ) -> Result<(), StoreError> {
        let mut state = self.state.lock().await;
        let entry = state
            .ledger
            .entry(ledger_key(claim))
            .or_insert_with(|| AdmissionEntry {
                fingerprint: claim.fingerprint.clone(),
                full: claim.full,
                outcome: outcome.to_owned(),
            });
        if entry.fingerprint == claim.fingerprint {
            entry.full |= claim.full;
        }
        Ok(())
    }

    async fn policy(&self, resource: &Resource) -> Result<ResourcePolicy, StoreError> {
        self.state
            .lock()
            .await
            .policies
            .get(resource)
            .cloned()
            .ok_or(StoreError::NotFound)
    }

    async fn standing(
        &self,
        resource: &Resource,
        identity: &PeerKey,
    ) -> Result<Option<RoleGrant>, StoreError> {
        let identity = identity
            .canonical_text()
            .map_err(|_| StoreError::NotFound)?;
        Ok(self
            .state
            .lock()
            .await
            .grants
            .get(&(resource.clone(), identity))
            .cloned())
    }

    async fn register_app_requester(
        &self,
        resource: &Resource,
        identity: &PeerKey,
        _device: &PeerKey,
        _now: i64,
    ) -> Result<bool, StoreError> {
        // this fixture keeps grants by peer key, so it has no separate identity rows.
        self.policy(resource).await?;
        Ok(!self
            .standing(resource, identity)
            .await?
            .is_some_and(|row| row.role == Role::Blocked || row.removed_at.is_some()))
    }

    async fn admit(
        &self,
        resource: &Resource,
        identity: &PeerKey,
        role: Role,
        expires_at: Option<i64>,
        receipt: AdmissionReceipt,
    ) -> Result<RoleGrant, StoreError> {
        if !role.is_assignable()
            || role.is_admin()
            || expires_at.is_some_and(|expires| expires <= receipt.at)
        {
            return Err(StoreError::Conflict("invalid fixture admission".to_owned()));
        }
        let identity_text = identity
            .canonical_text()
            .map_err(|_| StoreError::NotFound)?;
        let mut state = self.state.lock().await;
        if !state.policies.contains_key(resource) {
            return Err(StoreError::NotFound);
        }
        let key = (resource.clone(), identity_text.clone());
        let existing = state.grants.get(&key).cloned();
        if existing
            .as_ref()
            .is_some_and(|grant| grant.role == Role::Blocked || grant.removed_at.is_some())
        {
            return Err(StoreError::Conflict(
                "blocked or removed identity cannot be admitted".to_owned(),
            ));
        }
        let grant = existing
            .filter(|grant| {
                grant.expires_at.is_none_or(|expires| expires > receipt.at) && grant.role >= role
            })
            .unwrap_or_else(|| RoleGrant {
                subject: Subject::Identity {
                    identity_id: Uuid::new_v4(),
                },
                resource: resource.clone(),
                role,
                granted_by: receipt.by_node_id.clone(),
                granted_at: receipt.at,
                expires_at,
                removed_at: None,
            });
        let previous = state.grants.insert(key.clone(), grant.clone());
        let decision = KnockDecision {
            by_node_id: receipt.by_node_id,
            outcome: KnockStatus::Accepted,
            granted_role: None,
            at: receipt.at,
        };
        let claim = match self.knocks.claim_decision(receipt.knock_id, decision).await {
            Ok(Some(claim)) => claim,
            Ok(None) => {
                restore_grant(&mut state.grants, key, previous);
                return Err(StoreError::NotFound);
            }
            Err(error) => {
                restore_grant(&mut state.grants, key, previous);
                return Err(error);
            }
        };
        match self
            .knocks
            .start_accept_effect(receipt.knock_id, claim)
            .await
        {
            Ok(true) => {}
            Ok(false) => {
                restore_grant(&mut state.grants, key, previous);
                return Err(StoreError::NotFound);
            }
            Err(error) => {
                restore_grant(&mut state.grants, key, previous);
                return Err(error);
            }
        }
        if let Err(error) = self
            .knocks
            .complete_decision(
                receipt.knock_id,
                claim,
                Some(grant.role.as_str().to_owned()),
            )
            .await
        {
            restore_grant(&mut state.grants, key, previous);
            return Err(error);
        }
        Ok(grant)
    }
}

fn restore_grant(
    grants: &mut HashMap<(Resource, String), RoleGrant>,
    key: (Resource, String),
    previous: Option<RoleGrant>,
) {
    if let Some(previous) = previous {
        grants.insert(key, previous);
    } else {
        grants.remove(&key);
    }
}

pub(super) struct FixtureExtensions {
    registry: ExtRegistry,
    value: std::sync::Mutex<Value>,
}

impl Default for FixtureExtensions {
    fn default() -> Self {
        Self {
            registry: ExtRegistry::new(),
            value: std::sync::Mutex::new(json!("fixture")),
        }
    }
}

#[async_trait::async_trait]
impl AppExtensions for FixtureExtensions {
    fn registry(&self) -> &ExtRegistry {
        &self.registry
    }

    async fn read(&self, namespace: &str) -> Result<Value, PeerError> {
        if namespace != "hello_music" {
            return Err(PeerError::Invalid("unknown fixture namespace"));
        }
        Ok(self.value.lock().unwrap().clone())
    }

    async fn write(&self, namespace: &str, value: Value) -> Result<(), PeerError> {
        if namespace != "hello_music" {
            return Err(PeerError::Invalid("unknown fixture namespace"));
        }
        *self.value.lock().unwrap() = value;
        Ok(())
    }
}

pub(super) fn is_command(command: &str) -> bool {
    matches!(
        command,
        "knock"
            | "probeKnock"
            | "answerKnock"
            | "requestConsent"
            | "answerConsent"
            | "revokeConsent"
            | "readDataset"
            | "readExt"
            | "writeExt"
            | "setAppActivity"
            | "setAppStatus"
    )
}

impl CoreScenarioPeer {
    pub(super) async fn access_command(
        &self,
        core: &PeerCore,
        command: &str,
        args: &Fields,
        key: impl Fn(&str) -> Result<PeerKey, String>,
    ) -> Result<(), String> {
        let input = |name: &str| args.get(name).cloned().unwrap_or(Value::Null);
        let string = |name: &str| {
            args.get(name)
                .and_then(Value::as_str)
                .ok_or_else(|| format!("missing {name}"))
        };
        match command {
            "knock" => {
                let scope: WireKnockScope =
                    serde_json::from_value(input("scope")).map_err(display)?;
                let to = key("to")?;
                let scope = scope.to_store();
                let message = args
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned();
                if let Some(app) = args.get("app").and_then(Value::as_str) {
                    core.access()
                        .knock_for_app(app, &to, scope, message)
                        .await
                        .map_err(display)?;
                } else {
                    core.access()
                        .knock(&to, scope, message)
                        .await
                        .map_err(display)?;
                }
            }
            "probeKnock" => {
                let mut args = args.clone();
                args.insert("message".to_owned(), json!("knock"));
                let result = super::probe::send(
                    &self.network,
                    self.options.signer.key(),
                    &key("to")?,
                    &args,
                )
                .await?;
                *self.probe.lock().await = Some(result);
            }
            "answerKnock" => {
                let app = args.get("app").and_then(Value::as_str);
                let id = core
                    .snapshot()
                    .await
                    .map_err(display)?
                    .knocks_in
                    .iter()
                    .find(|row| {
                        row.status == KnockStatus::Pending
                            && app.is_none_or(|app| {
                                row.metadata
                                    .as_ref()
                                    .and_then(|metadata| metadata["app"].as_str())
                                    == Some(app)
                            })
                    })
                    .ok_or("no pending knock")?
                    .id;
                let decision = serde_json::from_value(input("decision")).map_err(display)?;
                let options = KnockAnswerOptions {
                    role: args
                        .get("role")
                        .cloned()
                        .map(serde_json::from_value)
                        .transpose()
                        .map_err(display)?,
                    expires_at: args.get("expiresAt").and_then(Value::as_i64),
                };
                let result = core.access().respond_to_knock(id, decision, options).await;
                if let Some(refused) = args.get("refused") {
                    let actual = match result {
                        Ok(()) => json!({"ok": true}),
                        Err(error) => {
                            let mut error = json!(error);
                            error["ok"] = json!(false);
                            error
                        }
                    };
                    return match_refusal(refused, &actual);
                }
                result.map_err(display)?;
            }
            "requestConsent" => {
                let relay = args
                    .get("relay")
                    .and_then(Value::as_str)
                    .map(key)
                    .transpose()?;
                core.consent()
                    .request(
                        string("app")?.to_owned(),
                        serde_json::from_value(input("scopes")).map_err(display)?,
                        "fixture".to_owned(),
                        relay,
                    )
                    .await
                    .map_err(display)?;
            }
            "answerConsent" => {
                let app = string("app")?;
                let id = core
                    .snapshot()
                    .await
                    .map_err(display)?
                    .consent
                    .into_iter()
                    .find(|row| row.app == app)
                    .ok_or("no pending consent request")?
                    .id;
                let answer = string("decision")?;
                if answer == "decline" {
                    core.consent().decline(&id).await.map_err(display)?;
                } else {
                    let access: ConsentAccess =
                        serde_json::from_value(input("decision")).map_err(display)?;
                    let expires_at = args
                        .get("ttlMs")
                        .and_then(Value::as_i64)
                        .and_then(|ttl| self.options.clock.now().get().checked_add(ttl));
                    core.consent()
                        .grant(&id, access, expires_at)
                        .await
                        .map_err(display)?;
                }
            }
            "revokeConsent" => core
                .consent()
                .revoke(string("app")?)
                .await
                .map_err(display)?,
            "setAppActivity" => core
                .consent()
                .set_activity(
                    string("app")?,
                    args.get("enabled")
                        .and_then(Value::as_bool)
                        .ok_or("missing enabled")?,
                )
                .await
                .map_err(display)?,
            "setAppStatus" => {
                let app = string("app")?;
                let status = args.get("status").cloned().unwrap_or(Value::Null);
                let status = if status.is_null() {
                    None
                } else {
                    Some(serde_json::from_value(status).map_err(display)?)
                };
                let result = core.for_app(app).set_status(status).await;
                let actual = match result {
                    Ok(()) => "allow".to_owned(),
                    Err(error) => {
                        let error = json!(error);
                        error["decision"]
                            .as_str()
                            .or_else(|| error["reason"].as_str())
                            .unwrap_or("failed")
                            .to_owned()
                    }
                };
                if actual != string("decision")? {
                    return Err(format!(
                        "expected decision {}, got {actual}",
                        string("decision")?
                    ));
                }
            }
            _ => {
                let scoped = core.for_app(string("app")?);
                let result = match command {
                    "readDataset" => scoped.read_dataset(string("name")?).await,
                    "readExt" => scoped.read_ext(string("namespace")?).await,
                    "writeExt" => scoped
                        .write_ext(string("namespace")?, input("value"))
                        .await
                        .map(|()| Value::Null),
                    _ => return Err("unknown access command".to_owned()),
                };
                let decision = match &result {
                    Ok(_) => json!("allow"),
                    Err(error) => {
                        let failure = json!(error);
                        failure
                            .get("decision")
                            .unwrap_or(&failure["reason"])
                            .clone()
                    }
                };
                if decision != input("decision") {
                    return Err(format!(
                        "expected decision {}, got {decision}",
                        input("decision")
                    ));
                }
                if command == "readExt"
                    && args
                        .get("value")
                        .is_some_and(|expected| result.as_ref().ok() != Some(expected))
                {
                    return Err(format!(
                        "expected extension value {}, got {result:?}",
                        input("value")
                    ));
                }
            }
        }
        Ok(())
    }
}

pub(super) fn view(snapshot: &crate::peer::PeerSnapshot, now: i64) -> Value {
    let InboxCounts { by_kind, .. } = &snapshot.inbox;
    let count = |kind| by_kind.get(kind).map_or(0, |count| count.unread);
    let mut granted: Vec<_> = snapshot
        .social
        .app_grants
        .iter()
        .filter(|row| {
            row.body.app != crate::peer::PEER_CORE_APP
                && !row.envelope.is_deleted()
                && row.body.expires_at.is_none_or(|end| end > now)
        })
        .map(|row| &row.body.app)
        .collect();
    granted.sort_unstable();
    granted.dedup();
    json!({
        "pendingApps": snapshot.consent.iter().map(|row| &row.app).collect::<Vec<_>>(),
        "grantedApps": granted,
        "knocksIn": snapshot.knocks_in.iter().map(|row| row.status).collect::<Vec<_>>(),
        "knocksOut": snapshot.knocks_out.iter().map(|row| row.status).collect::<Vec<_>>(),
        "inboxKnocks": count("knock"),
        "inboxOutcomes": count("knock-outcome"),
    })
}
