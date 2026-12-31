use std::{
    collections::{BTreeMap, HashMap},
    sync::Arc,
};

use async_trait::async_trait;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    acl::{
        AdmissionClaim, AdmissionEntry, AdmissionHostKey, AdmissionReceipt, Resource, ResourceHost,
        ResourcePolicy, Role, RoleGrant, Subject,
    },
    error::StoreError,
    identity::PeerKey,
    inbox::read_model::InboxCounts,
    invite::{policy::InviteUsage, AppInviteAnswer, AppInviteStatus},
    knock::{KnockDecision, KnockStatus, KnockStore},
    peer::{AppExtensions, ConsentAccess, InviteInput, KnockAnswerOptions, PeerCore, PeerError},
    protocol::kinds::knock::WireKnockScope,
    record::ExtRegistry,
};

use super::{cast_key, display, match_refusal, CastName, CoreScenarioPeer, Fields};

/// pending incoming app knocks, optionally for one app and one requester key text.
pub(crate) fn pending_knocks<'a>(
    rows: &'a [crate::knock::KnockRecord],
    app: Option<&'a str>,
    from: Option<&'a str>,
) -> impl Iterator<Item = &'a crate::knock::KnockRecord> + 'a {
    rows.iter().filter(move |row| {
        let metadata = |field: &str| {
            row.metadata
                .as_ref()
                .and_then(|metadata| metadata[field].as_str())
        };
        row.status == KnockStatus::Pending
            && app.is_none_or(|app| metadata("app") == Some(app))
            && from.is_none_or(|from| row.node_id == from || metadata("identity") == Some(from))
    })
}

#[derive(Default)]
struct ResourceState {
    policies: HashMap<Resource, ResourcePolicy>,
    grants: HashMap<(Resource, String), RoleGrant>,
    ledger: HashMap<(String, String, &'static str, String), AdmissionEntry>,
    admission_keys: HashMap<String, AdmissionHostKey>,
    invites: HashMap<(Resource, String), (Role, InviteUsage)>,
}

pub(crate) struct FixtureResourceHost {
    state: tokio::sync::Mutex<ResourceState>,
    knocks: Arc<crate::knock::MemoryKnockStore>,
}

impl FixtureResourceHost {
    pub(crate) fn new(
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
                admission_keys: HashMap::new(),
                invites: HashMap::new(),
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

    async fn create_invite(&self, app: &str, code: &str, role: Role, usage: InviteUsage) {
        let mut state = self.state.lock().await;
        let key = (Resource::app(app.to_owned()), code.to_owned());
        state.invites.insert(key, (role, usage));
    }

    /// an explicit admin grant: lets `identity` in at `role` with no knock and no invite.
    async fn add_member(
        &self,
        app: &str,
        identity: String,
        role: Role,
        now: i64,
    ) -> Result<(), String> {
        let mut state = self.state.lock().await;
        let resource = Resource::app(app.to_owned());
        if !state.policies.contains_key(&resource) {
            return Err("app is not hosted here".to_owned());
        }
        let key = (resource.clone(), identity);
        match state.grants.get(&key) {
            Some(grant) if grant.role == Role::Blocked => {
                return Err("blocked identity cannot be added".to_owned());
            }
            // an existing live grant stays as it is, so a repeated add changes nothing.
            Some(grant) if grant.removed_at.is_none() && grant.role >= Role::Viewer => {
                return Ok(());
            }
            _ => {}
        }
        state.grants.insert(
            key,
            RoleGrant {
                subject: Subject::Identity {
                    identity_id: Uuid::new_v4(),
                },
                resource,
                role,
                granted_by: "fixture-admin".to_owned(),
                granted_at: now,
                expires_at: None,
                removed_at: None,
            },
        );
        Ok(())
    }

    /// marks a live grant removed, as the host admin would; a later redeem or knock sees it.
    async fn remove_member(&self, app: &str, identity: String, now: i64) -> Result<(), String> {
        let mut state = self.state.lock().await;
        let grant = state
            .grants
            .get_mut(&(Resource::app(app.to_owned()), identity))
            .filter(|grant| grant.removed_at.is_none() && grant.role >= Role::Viewer)
            .ok_or("no live member to remove")?;
        grant.removed_at = Some(now);
        Ok(())
    }

    /// the sqlite `answer_on` order, in memory: no unknown, blocked or removed caller learns
    /// anything, a live member at the code's role joins without a use, then the code's state.
    async fn answer_invite(
        &self,
        resource: &Resource,
        code: &str,
        caller: &PeerKey,
        now: i64,
        redeem: bool,
    ) -> Result<AppInviteAnswer, StoreError> {
        let Ok(caller) = caller.canonical_text() else {
            return Ok(AppInviteAnswer::unavailable());
        };
        let mut state = self.state.lock().await;
        let Some((role, usage)) = state
            .invites
            .get(&(resource.clone(), code.to_owned()))
            .copied()
        else {
            return Ok(AppInviteAnswer::unavailable());
        };
        let key = (resource.clone(), caller);
        let standing = state.grants.get(&key);
        if !state.policies.contains_key(resource)
            || standing
                .is_some_and(|grant| grant.role == Role::Blocked || grant.removed_at.is_some())
        {
            return Ok(AppInviteAnswer::unavailable());
        }
        let joined = |role| AppInviteAnswer {
            status: AppInviteStatus::Joined,
            role: Some(role),
            expires_at: None,
            bound: false,
        };
        if let Some(live) = standing
            .filter(|grant| grant.expires_at.is_none_or(|at| at > now) && grant.role >= role)
        {
            return Ok(joined(live.role));
        }
        let status = AppInviteStatus::from(usage.availability(now));
        if !redeem || status != AppInviteStatus::Available {
            return Ok(AppInviteAnswer {
                status,
                role: Some(role),
                expires_at: usage.expires_at,
                bound: false,
            });
        }
        if let Some((_, usage)) = state.invites.get_mut(&(resource.clone(), code.to_owned())) {
            usage.use_count += 1;
        }
        state.grants.insert(
            key,
            RoleGrant {
                subject: Subject::Identity {
                    identity_id: Uuid::new_v4(),
                },
                resource: resource.clone(),
                role,
                granted_by: format!("invite:{code}"),
                granted_at: now,
                expires_at: None,
                removed_at: None,
            },
        );
        Ok(joined(role))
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

    async fn admission_key(&self, app: &str) -> Result<Option<AdmissionHostKey>, StoreError> {
        Ok(self.state.lock().await.admission_keys.get(app).cloned())
    }

    async fn rotate_admission_key(
        &self,
        key: &AdmissionHostKey,
        _now_ms: i64,
    ) -> Result<(), StoreError> {
        let mut state = self.state.lock().await;
        if state
            .admission_keys
            .get(&key.app)
            .is_some_and(|held| held.generation >= key.generation)
        {
            return Err(StoreError::Conflict(
                "stale admission key generation".to_owned(),
            ));
        }
        state.admission_keys.insert(key.app.clone(), key.clone());
        Ok(())
    }

    async fn inspect_invite(
        &self,
        resource: &Resource,
        code: &str,
        caller: &PeerKey,
        now: i64,
    ) -> Result<AppInviteAnswer, StoreError> {
        self.answer_invite(resource, code, caller, now, false).await
    }

    async fn redeem_invite(
        &self,
        resource: &Resource,
        code: &str,
        caller: &PeerKey,
        now: i64,
    ) -> Result<AppInviteAnswer, StoreError> {
        self.answer_invite(resource, code, caller, now, true).await
    }

    async fn redeem_invite_for_device(
        &self,
        resource: &Resource,
        code: &str,
        caller: &PeerKey,
        _device: &PeerKey,
        now: i64,
    ) -> Result<AppInviteAnswer, StoreError> {
        self.answer_invite(resource, code, caller, now, true).await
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
            | "createInvite"
            | "redeemInvite"
            | "removeMember"
            | "addMember"
            | "notifyAdded"
            | "probeAdded"
            | "leaveApp"
            | "checkAccess"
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
                let from = args
                    .get("from")
                    .map(|_| key("from")?.canonical_text().map_err(display))
                    .transpose()?;
                let snapshot = core.snapshot().await.map_err(display)?;
                let id = pending_knocks(&snapshot.knocks_in, app, from.as_deref())
                    .next()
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
            "addMember" | "notifyAdded" => {
                let app = string("app")?;
                let member = key("member")?;
                if command == "addMember" {
                    let host = self
                        .options
                        .resource_host
                        .as_ref()
                        .ok_or("peer hosts no fixture resources")?;
                    let role = match args.get("role") {
                        Some(role) => serde_json::from_value(role.clone()).map_err(display)?,
                        None => Role::Viewer,
                    };
                    let now = self.options.clock.now().get();
                    let identity = member.canonical_text().map_err(display)?;
                    host.add_member(app, identity, role, now / 1000).await?;
                }
                let queued = core
                    .access()
                    .notify_app_added(&member, app)
                    .await
                    .map_err(display)?;
                if let Some(expected) = args.get("queued").and_then(Value::as_bool) {
                    if queued != expected {
                        return Err(format!("expected queued {expected}, got {queued}"));
                    }
                }
            }
            "probeAdded" => {
                let claim = match args.get("claim") {
                    Some(_) => key("claim")?,
                    None => self.options.signer.key().clone(),
                };
                let reply = super::probe::added(
                    &self.network,
                    self.options.signer.key(),
                    &key("to")?,
                    &claim,
                    string("app")?,
                    self.options.clock.now().get(),
                )
                .await?;
                *self.relay_reply.lock().await = Some(reply);
            }
            "createInvite" | "removeMember" => {
                let host = self
                    .options
                    .resource_host
                    .as_ref()
                    .ok_or("peer hosts no fixture resources")?;
                let now = self.options.clock.now().get();
                if command == "removeMember" {
                    let member = key("member")?.canonical_text().map_err(display)?;
                    return host.remove_member(string("app")?, member, now / 1000).await;
                }
                let role = match args.get("role") {
                    Some(role) => serde_json::from_value(role.clone()).map_err(display)?,
                    None => Role::Viewer,
                };
                let usage = InviteUsage {
                    is_active: true,
                    expires_at: args
                        .get("ttlMs")
                        .and_then(Value::as_i64)
                        .map(|ttl| (now + ttl) / 1000),
                    max_uses: args.get("uses").and_then(Value::as_i64).unwrap_or(0),
                    use_count: 0,
                };
                host.create_invite(string("app")?, string("code")?, role, usage)
                    .await;
            }
            "redeemInvite" => {
                let input = InviteInput::new(
                    key("at")?,
                    string("app")?.to_owned(),
                    string("code")?.to_owned(),
                );
                let actual = json!(core.invites().redeem(input).await.map_err(display)?);
                let mut expected = json!({ "status": string("result")? });
                if let Some(role) = args.get("role") {
                    expected["role"] = role.clone();
                }
                if !super::super::runner::matches(&expected, &actual) {
                    return Err(format!("expected invite {expected}, got {actual}"));
                }
            }
            "leaveApp" => {
                let result = core.leave_app(&key("at")?, string("app")?).await;
                return super::refusal(result, args);
            }
            "checkAccess" => {
                let request = json!({"method": "access_check_app", "params": {
                    "authority": key("at")?.canonical_text().map_err(display)?,
                    "app": string("app")?,
                }});
                let actual = crate::peer::bridge_handle(core, request).await;
                if actual["value"] != input("result") {
                    return Err(format!("expected access {}, got {actual}", input("result")));
                }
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
        "inboxAdded": count("app-added"),
        "joinedApps": snapshot.joined_apps.iter().map(|row| json!({
            "authority": super::name_of(&row.authority).unwrap_or_default(),
            "app": row.app,
        })).collect::<Vec<_>>(),
    })
}
