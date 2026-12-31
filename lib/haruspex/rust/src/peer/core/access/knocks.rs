use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use crate::{
    acl::{Resource, ResourceKnockPolicy, Role},
    devices::DeviceOp,
    error::StoreError,
    friend::FriendStatus,
    identity::PeerKey,
    inbox::InboxStore,
    knock::{KnockDecision, KnockDirection, KnockRecord, KnockScope, KnockStatus, KnockStore},
    peer::Stream,
    protocol::{
        decode_requester_knock_outcome_v1, encode_requester_knock_outcome_v1,
        kinds::knock::WireKnockScope, CoreMessage, FriendzMessage,
    },
    social::{
        mutuals::{MutualsTicket, MUTUALS_TICKET_KEY},
        valid_request_intro, ContactProfile, Reachability, UnixMillis, REQUEST_PROFILE_KEY,
    },
};

use super::super::{
    devices::{sync, AppDeviceIdentity},
    frame, Context, KnockAudience, PeerCore, PeerError, PeerFinding,
};
use super::intent::{Checked, Request as IntentRequest, STORED_CARD, STORED_INTENT};
use crate::relay::admission::request::{Direct, Op, Opened, Text};

const MAX_PENDING: usize = 256;
const MAX_PER_FRIEND: usize = 8;
const MAX_PENDING_PER_APP: usize = 32;

enum Exchange {
    Ack,
    Outcome(KnockStatus),
}

#[cfg(test)]
#[cfg(feature = "test-utils")]
mod tests {
    use super::*;
    use crate::{
        identity::Ed25519Signer,
        knock::MemoryKnockStore,
        peer::PeerOptions,
        social::{MemorySocialStore, SenderProfile},
        testing::peer::{LoopbackNetwork, ManualClock, SeqIds},
    };
    use std::sync::Arc;

    #[tokio::test]
    async fn app_outcome_requires_the_pending_authority_and_app() {
        let signer = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
        let key = signer.key().clone();
        let store = Arc::new(MemoryKnockStore::default());
        let mut options = PeerOptions::new(
            SenderProfile {
                name: "member".into(),
                bio: None,
                avatar: None,
                accent: None,
            },
            Arc::new(MemorySocialStore::new(key.clone()).unwrap()),
            Arc::new(LoopbackNetwork::default().transport_for(key)),
            signer,
            Arc::new(ManualClock::default()),
            Arc::new(SeqIds::new("knock")),
        );
        options.knock_store = Some(store.clone());
        let peer = PeerCore::open(options).unwrap();
        let authority = Ed25519Signer::from_seed(&[2; 32]).key().clone();
        let other = Ed25519Signer::from_seed(&[3; 32]).key().clone();
        let id = Uuid::new_v4();
        let reply = |app: &str| {
            let mut outcome =
                encode_requester_knock_outcome_v1(&id.to_string(), "accepted").unwrap();
            if let CoreMessage::KnockOutcome { app: scope, .. } = &mut outcome {
                *scope = Some(app.into());
            }
            outcome
        };
        assert!(!peer
            .inner
            .apply_knock_outcome(&authority, &reply("wall"))
            .await
            .unwrap());
        store
            .create_knock_with_id(
                id,
                &authority.canonical_text().unwrap(),
                KnockDirection::Outbound,
                KnockScope::Resource {
                    resource_id: "wall".into(),
                    requested_role: None,
                },
                String::new(),
                1,
                0,
                Some(json!({"app": "wall"})),
            )
            .await
            .unwrap();
        for (sender, app) in [(&other, "wall"), (&authority, "elsewhere")] {
            assert!(!peer
                .inner
                .apply_knock_outcome(sender, &reply(app))
                .await
                .unwrap());
        }
        assert!(peer.joined_apps().await.unwrap().is_empty());
        assert!(peer
            .inner
            .apply_knock_outcome(&authority, &reply("wall"))
            .await
            .unwrap());
        assert!(!peer
            .inner
            .apply_knock_outcome(&authority, &reply("wall"))
            .await
            .unwrap());
        let joined = peer.joined_apps().await.unwrap();
        assert_eq!(joined.len(), 1);
        assert_eq!(
            (&joined[0].authority, joined[0].app.as_str()),
            (&authority, "wall")
        );
    }
}

#[derive(Debug, Serialize, thiserror::Error)]
#[error("{detail}")]
pub struct KnockError {
    pub reason: KnockErrorCode,
    pub detail: &'static str,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq, zod_gen_derive::ZodSchema)]
pub enum KnockErrorCode {
    #[serde(rename = "refused")]
    Refused,
    #[serde(rename = "unreachable")]
    Unreachable,
    #[serde(rename = "not_found")]
    NotFound,
    #[serde(rename = "already_pending")]
    AlreadyPending,
    #[serde(rename = "unavailable")]
    Unavailable,
    #[serde(rename = "strong_required")]
    StrongRequired,
    #[serde(rename = "failed")]
    Failed,
}

use KnockErrorCode::*;

impl KnockError {
    fn new(reason: KnockErrorCode, detail: &'static str) -> Self {
        Self { reason, detail }
    }
}

impl From<PeerError> for KnockError {
    fn from(_: PeerError) -> Self {
        Self::new(Failed, "knock operation failed")
    }
}

impl From<StoreError> for KnockError {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Conflict(_) => {
                Self::new(AlreadyPending, "a knock for this scope is pending")
            }
            _ => PeerError::from(error).into(),
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KnockAnswer {
    Accept,
    Deny,
    Ignore,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnockAnswerOptions {
    pub role: Option<Role>,
    pub expires_at: Option<i64>,
}

pub struct PeerAccess<'a>(pub(in crate::peer::core) &'a Context);

impl PeerAccess<'_> {
    pub(crate) async fn admin_request_identity(
        &self,
        row: &KnockRecord,
    ) -> Result<Option<(PeerKey, bool, bool)>, crate::peer::admin::AdminError> {
        use crate::peer::admin::AdminError;
        let Ok(node) = PeerKey::parse(&row.node_id) else {
            return Ok(None);
        };
        // app admission writes this identity after authenticating the sender;
        // the incoming message has no identity field.
        let admitted = row
            .app_qualified()
            .then(|| row.metadata.as_ref()?.get("identity")?.as_str())
            .flatten()
            .and_then(|key| PeerKey::parse(key).ok());
        let identity = match admitted {
            Some(identity) => identity,
            None => match self
                .0
                .app_device_identity(&node, None)
                .await
                .map_err(|_| AdminError::Failed)?
            {
                AppDeviceIdentity::Active(identity) => identity,
                AppDeviceIdentity::Refused => return Ok(None),
                AppDeviceIdentity::Unproven => {
                    let (_, friend) = self
                        .0
                        .friend_standing(&node)
                        .await
                        .map_err(|_| AdminError::Failed)?;
                    return Ok(friend.then_some((node, true, true)));
                }
            },
        };
        let (has_edge, friend) = self
            .0
            .friend_standing(&identity)
            .await
            .map_err(|_| AdminError::Failed)?;
        Ok(Some((identity, has_edge, friend)))
    }

    pub(crate) async fn admin_invite_payload(
        &self,
        id: &str,
        code: String,
    ) -> Result<crate::peer::admin::AdminInvitePayload, crate::peer::admin::AdminError> {
        use crate::peer::admin::{AdminError, AdminInvitePayload, AdminInviterCard};
        let app = self
            .0
            .inbox()
            .get_app(id)
            .await
            .map_err(|_| AdminError::Failed)?;
        let profile = self.0.own_profile().await.map_err(|_| AdminError::Failed)?;
        let (title, relay_hints) = match app {
            Some(app) => (
                app.name,
                app.relay.into_iter().map(|relay| relay.key).collect(),
            ),
            None => (id.to_owned(), Vec::new()),
        };
        Ok(AdminInvitePayload::Invite {
            node_id: self.0.options.signer.key().clone(),
            resource_id: id.to_owned(),
            code,
            title,
            relay_hints,
            inviter: AdminInviterCard {
                name: profile.card.name,
                key: self.0.key().clone(),
            },
            admission: self.0.admission_offer(id).await,
        })
    }
}

impl PeerCore {
    pub fn access(&self) -> PeerAccess<'_> {
        PeerAccess(&self.inner)
    }
}

impl PeerAccess<'_> {
    pub async fn knock(
        &self,
        to: &PeerKey,
        scope: KnockScope,
        message: String,
    ) -> Result<Uuid, KnockError> {
        self.knock_with_app(None, to, scope, message).await
    }

    pub async fn knock_for_app(
        &self,
        app: &str,
        to: &PeerKey,
        scope: KnockScope,
        message: String,
    ) -> Result<Uuid, KnockError> {
        self.knock_with_app(Some(app), to, scope, message).await
    }

    async fn knock_with_app(
        &self,
        app: Option<&str>,
        to: &PeerKey,
        scope: KnockScope,
        message: String,
    ) -> Result<Uuid, KnockError> {
        let ctx = self.0;
        let _changed = ctx.changed_on_return();
        let store = ctx.knock_store()?;
        ctx.ensure_hydrated().await?;
        if to == ctx.key()
            || !valid_scope(&scope)
            || !valid_request_intro(&message)
            || app.is_some_and(|app| {
                app.is_empty()
                    || app.chars().count() > 256
                    || !matches!(&scope, KnockScope::Resource { resource_id, .. } if resource_id == app)
            })
        {
            return Err(KnockError::new(Refused, "invalid knock"));
        }
        let row = {
            let _knocks = ctx.knock_lock.lock().await;
            if !ctx.knock_target_allowed(to, app.is_some()).await? {
                return Err(KnockError::new(
                    Unreachable,
                    if app.is_some() {
                        "direct app transport is unavailable"
                    } else {
                        "direct friend transport is unavailable"
                    },
                ));
            }
            let node = text(to)?;
            let pending: Vec<_> = store
                .list_pending()
                .await?
                .into_iter()
                .filter(|row| row.direction == KnockDirection::Outbound)
                .collect();
            if pending.len() >= MAX_PENDING
                || pending.iter().filter(|row| row.node_id == node).count() >= MAX_PER_FRIEND
            {
                return Err(KnockError::new(Refused, "outbound knock limit reached"));
            }
            let id = Uuid::new_v5(
                &Uuid::NAMESPACE_OID,
                ctx.options.ids.next("knock").as_bytes(),
            );
            let metadata = match app {
                Some(app) => {
                    let card = ctx
                        .request_profile(to)
                        .await?
                        .and_then(|ext| ext.get::<ContactProfile>(REQUEST_PROFILE_KEY));
                    let role = match &scope {
                        KnockScope::Resource { requested_role, .. } => *requested_role,
                        _ => None,
                    };
                    let intent = ctx.sign_intent(IntentRequest {
                        id: &id.to_string(),
                        authority: to,
                        app,
                        op: Op::Knock,
                        role,
                        code: None,
                        card: card.clone(),
                        message: &message,
                    })?;
                    let mut metadata = json!({ "app": app });
                    if let Some(intent) = intent {
                        metadata[STORED_CARD] =
                            serde_json::to_value(card).map_err(PeerError::from)?;
                        metadata[STORED_INTENT] = intent;
                    }
                    Some(metadata)
                }
                None => None,
            };
            store
                .create_knock_with_id(
                    id,
                    &node,
                    KnockDirection::Outbound,
                    scope,
                    message,
                    ctx.options.clock.now().get() / 1000,
                    0,
                    metadata,
                )
                .await?
        };
        match ctx.exchange_knock(to, &row).await {
            Ok(Some(Exchange::Ack)) => Ok(row.id),
            result => {
                // the authority is offline: its relay hub holds a sealed copy until it pulls.
                #[cfg(feature = "seal")]
                if let (Err(PeerError::Dial(_)), Some(app)) = (&result, app) {
                    if let Err(error) = ctx.hand_off_request(to, app, &row).await {
                        ctx.finding("admission_hand_off_failed", error);
                    }
                }
                let _ = result;
                Err(KnockError::new(
                    Unreachable,
                    "knock pending without acknowledgement",
                ))
            }
        }
    }

    pub(crate) async fn lock_admin_knocks(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.0.knock_lock.lock().await
    }

    pub(crate) async fn ignore_admin_knock(
        &self,
        id: Uuid,
        resource: &crate::peer::admin::AdminResource,
    ) -> Result<(), KnockError> {
        let ctx = self.0;
        let _changed = ctx.changed_on_return();
        let store = ctx.knock_store()?;
        let row = store
            .get_knock(id)
            .await?
            .filter(|row| resource.matches_knock(row) && row.status == KnockStatus::Pending)
            .ok_or(KnockError::new(NotFound, "pending knock not found"))?;
        let to = PeerKey::parse(&row.node_id)
            .map_err(|_| KnockError::new(Refused, "invalid requester"))?;
        accept_existing_knock(
            store,
            id,
            &row,
            KnockAnswer::Ignore,
            Default::default(),
            ctx,
            &to,
        )
        .await?;
        Ok(())
    }

    pub async fn respond_to_knock(
        &self,
        id: Uuid,
        answer: KnockAnswer,
        options: KnockAnswerOptions,
    ) -> Result<(), KnockError> {
        let ctx = self.0;
        let _changed = ctx.changed_on_return();
        let store = ctx.knock_store()?;
        ctx.ensure_hydrated().await?;
        let resolved = {
            let _knocks = ctx.knock_lock.lock().await;
            let row = store
                .get_knock(id)
                .await?
                .filter(|row| {
                    row.direction == KnockDirection::Inbound && row.status == KnockStatus::Pending
                })
                .filter(|row| ctx.options.admin_authority.is_none() || !row.app_qualified())
                .ok_or(KnockError::new(NotFound, "pending knock not found"))?;
            let to = PeerKey::parse(&row.node_id)
                .map_err(|_| KnockError::new(Refused, "invalid requester"))?;
            let app = row
                .metadata
                .as_ref()
                .and_then(|metadata| metadata["app"].as_str());
            let resolved = if matches!(answer, KnockAnswer::Accept) {
                if let Some(app) = app {
                    if app.is_empty() || app.chars().count() > 256 {
                        return Err(KnockError::new(Refused, "invalid app resource"));
                    }
                    let host = ctx
                        .options
                        .resource_host
                        .as_deref()
                        .ok_or(KnockError::new(Unavailable, "no resource host configured"))?;
                    let resource = Resource::app(app);
                    host.policy(&resource).await?;
                    let identity_text = row
                        .metadata
                        .as_ref()
                        .and_then(|metadata| metadata["identity"].as_str())
                        .ok_or(KnockError::new(Refused, "invalid requester identity"))?;
                    let identity = PeerKey::parse(identity_text)
                        .map_err(|_| KnockError::new(Refused, "invalid requester identity"))?;
                    let standing = host.standing(&resource, &identity).await?;
                    if standing.is_some_and(|grant| {
                        grant.role == Role::Blocked || grant.removed_at.is_some()
                    }) {
                        return Err(KnockError::new(
                            Refused,
                            "blocked or removed identity cannot be admitted",
                        ));
                    }
                    let requested = match &row.scope {
                        KnockScope::Resource { requested_role, .. } => *requested_role,
                        _ => None,
                    };
                    let role = options.role.or(requested).unwrap_or(Role::Viewer);
                    if !role.is_assignable() {
                        return Err(KnockError::new(Refused, "a knock cannot grant this role"));
                    }
                    if role.is_admin() {
                        return Err(KnockError::new(
                            StrongRequired,
                            "privileged grants require strong authorization",
                        ));
                    }
                    let now = ctx.options.clock.now().get() / 1000;
                    if options.expires_at.is_some_and(|expires| expires <= now) {
                        return Err(KnockError::new(
                            Refused,
                            "grant expiry must be in the future",
                        ));
                    }
                    host.admit(
                        &resource,
                        &identity,
                        role,
                        options.expires_at,
                        crate::acl::AdmissionReceipt {
                            knock_id: id,
                            by_node_id: text(ctx.key())?,
                            at: now,
                        },
                    )
                    .await?;
                    Some(
                        store
                            .get_knock(id)
                            .await?
                            .ok_or(KnockError::new(NotFound, "pending knock not found"))?,
                    )
                } else {
                    accept_existing_knock(store, id, &row, answer, options, ctx, &to).await?
                }
            } else {
                accept_existing_knock(store, id, &row, answer, options, ctx, &to).await?
            };
            resolved.map(|resolved| (to, resolved))
        };
        if let Some((to, resolved)) = resolved {
            self.send_knock_outcome(&to, &resolved).await?;
        }
        Ok(())
    }

    pub(crate) async fn publish_knock_decision(&self, id: Uuid) -> Result<(), KnockError> {
        let _changed = self.0.changed_on_return();
        let row = self
            .0
            .knock_store()?
            .get_knock(id)
            .await?
            .ok_or(KnockError::new(NotFound, "resolved knock not found"))?;
        let to = PeerKey::parse(&row.node_id)
            .map_err(|_| KnockError::new(Refused, "invalid requester"))?;
        self.send_knock_outcome(&to, &row).await
    }

    async fn send_knock_outcome(&self, to: &PeerKey, row: &KnockRecord) -> Result<(), KnockError> {
        let ctx = self.0;
        if let Some(outcome) = outcome(row) {
            let app_qualified = matches!(&outcome, CoreMessage::KnockOutcome { app: Some(_), .. });
            let admitted = app_qualified || ctx.knock_admitted(to, false).await?;
            if admitted {
                let body = serde_json::to_value(outcome).map_err(PeerError::from)?;
                // knock outcomes have no relay proof and are retried by the requester.
                let _ = ctx.send(to, body).await;
            }
        }
        Ok(())
    }
}

async fn accept_existing_knock(
    store: &dyn KnockStore,
    id: Uuid,
    row: &KnockRecord,
    answer: KnockAnswer,
    options: KnockAnswerOptions,
    ctx: &Context,
    to: &PeerKey,
) -> Result<Option<KnockRecord>, KnockError> {
    let now = ctx.options.clock.now();
    let accepted = match answer {
        KnockAnswer::Ignore => {
            let mut tx = ctx.options.store.begin().await.map_err(PeerError::from)?;
            let ignored_identity = match row
                .metadata
                .as_ref()
                .and_then(|metadata| metadata["identity"].as_str())
            {
                Some(identity) => PeerKey::parse(identity)
                    .map_err(|_| KnockError::new(Refused, "invalid requester identity"))?,
                None => to.clone(),
            };
            let marker = match sync::write_ignored_identity(
                tx.as_mut(),
                &ignored_identity,
                ctx.options.signer.key(),
                now,
            )
            .await
            {
                Ok(marker) => marker,
                Err(error) => {
                    tx.rollback().await;
                    return Err(error.into());
                }
            };
            tx.commit().await.map_err(PeerError::from)?;
            ctx.queue_sync(vec![marker]);
            store.delete_knock(id).await?;
            return Ok(None);
        }
        KnockAnswer::Accept => {
            let requested = match &row.scope {
                KnockScope::Resource { requested_role, .. } => *requested_role,
                _ => None,
            };
            let role = options.role.or(requested);
            if role == Some(Role::Blocked) {
                return Err(KnockError::new(Refused, "a knock cannot grant blocked"));
            }
            if matches!(role, Some(Role::Admin | Role::Root)) {
                return Err(KnockError::new(
                    StrongRequired,
                    "privileged grants require strong authorization",
                ));
            }
            if options.role.is_some()
                || options.expires_at.is_some()
                || matches!(row.scope, KnockScope::Resource { .. })
            {
                return Err(KnockError::new(
                    Unavailable,
                    "no resource grant store configured",
                ));
            }
            true
        }
        KnockAnswer::Deny => false,
    };
    let decision = KnockDecision {
        outcome: if accepted {
            KnockStatus::Accepted
        } else {
            KnockStatus::Denied
        },
        by_node_id: text(ctx.key())?,
        granted_role: None,
        at: now.get() / 1000,
    };
    let resolved = if accepted {
        let claim = store
            .claim_decision(id, decision)
            .await?
            .ok_or(KnockError::new(NotFound, "pending knock not found"))?;
        if !store.start_accept_effect(id, claim).await? {
            return Err(KnockError::new(NotFound, "pending knock not found"));
        }
        store.complete_decision(id, claim, None).await?
    } else {
        store
            .reject_decision(id, decision)
            .await?
            .ok_or(KnockError::new(NotFound, "pending knock not found"))?
    };
    Ok(Some(resolved))
}

fn valid_scope(scope: &KnockScope) -> bool {
    match scope {
        KnockScope::Resource { resource_id, .. } => {
            !resource_id.is_empty() && resource_id.len() <= 256
        }
        KnockScope::Account { requested_username } => requested_username
            .as_ref()
            .is_none_or(|name| name.len() <= 256),
        KnockScope::Browse => true,
    }
}

fn text(key: &PeerKey) -> Result<String, PeerError> {
    key.canonical_text()
        .map_err(|_| PeerError::Invalid("invalid peer key"))
}

fn inbound_id(peer: &str, wire_id: &str) -> Uuid {
    // wire ids are strings; separate inbound ids by authenticated sender without changing the KnockStore.
    Uuid::new_v5(
        &Uuid::NAMESPACE_OID,
        format!("haruspex.knock:{peer}:{wire_id}").as_bytes(),
    )
}

fn wire_id(row: &KnockRecord) -> Option<&str> {
    row.metadata.as_ref()?.get("peerWireId")?.as_str()
}

fn outcome(row: &KnockRecord) -> Option<CoreMessage> {
    let mut outcome =
        encode_requester_knock_outcome_v1(wire_id(row)?, row.status.requester_status())?;
    if let CoreMessage::KnockOutcome { app, .. } = &mut outcome {
        *app = row
            .metadata
            .as_ref()
            .and_then(|metadata| metadata["app"].as_str())
            .map(str::to_owned);
    }
    Some(outcome)
}

impl Context {
    async fn resource_knock_identity(
        &self,
        from: &PeerKey,
        app: &str,
        is_friend: bool,
        device: &PeerKey,
        proof: Option<&[DeviceOp]>,
    ) -> Result<Option<PeerKey>, PeerError> {
        if app.is_empty()
            || app.chars().count() > 256
            || from == self.key()
            || self.options.knock_store.is_none()
            || self.options.resource_host.is_none()
        {
            return Ok(None);
        }
        let host = self
            .options
            .resource_host
            .as_deref()
            .expect("checked above");
        let resource = Resource::app(app);
        let policy = match host.policy(&resource).await {
            Ok(policy) => policy,
            Err(StoreError::NotFound) => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        policy.validate()?;
        if policy.knock == ResourceKnockPolicy::Off
            || self
                .inbox()
                .get_app(app)
                .await
                .map_err(|_| PeerError::Invalid("app registry unavailable"))?
                .is_some_and(|entry| !entry.is_discoverable())
        {
            return Ok(None);
        }
        let Some(identity) = self
            .app_request_identity(from, is_friend, device, proof)
            .await?
        else {
            return Ok(None);
        };
        let is_friend = if proof.is_some() || self.options.devices.is_none() {
            self.friend_standing(&identity).await?.1
        } else {
            is_friend
        };
        if (policy.knock == ResourceKnockPolicy::Friends && !is_friend)
            || (is_friend && !self.knock_admitted(&identity, true).await?)
        {
            return Ok(None);
        }
        let standing = match host.standing(&resource, &identity).await {
            Ok(standing) => standing,
            Err(StoreError::NotFound) if proof.is_some() => None,
            Err(StoreError::NotFound) => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        // only the admin writer can approve a fresh request over a removed grant.
        if standing.is_some_and(|grant| {
            grant.role == Role::Blocked
                || (grant.removed_at.is_some() && self.options.admin_authority.is_none())
        }) {
            return Ok(None);
        }
        let mut tx = self.options.store.begin().await?;
        let ignored = self
            .is_ignored_identity(tx.as_mut(), &identity, self.options.clock.now())
            .await?;
        tx.rollback().await;
        if ignored {
            self.request_suppressed();
            return Ok(None);
        }
        Ok(Some(identity))
    }

    fn knock_store(&self) -> Result<&dyn KnockStore, KnockError> {
        self.options
            .knock_store
            .as_deref()
            .ok_or(KnockError::new(Unavailable, "no knock store configured"))
    }

    pub(in crate::peer::core) async fn knock_records(
        &self,
    ) -> Result<(Vec<KnockRecord>, Vec<KnockRecord>), PeerError> {
        let Some(store) = self.options.knock_store.as_deref() else {
            return Ok((Vec::new(), Vec::new()));
        };
        let (mut inbound, mut outbound): (Vec<_>, Vec<_>) = store
            .list_all()
            .await?
            .into_iter()
            .partition(|row| row.direction == KnockDirection::Inbound);
        if self.options.admin_authority.is_some() {
            inbound.retain(|row| !row.app_qualified());
        }
        inbound.truncate(MAX_PENDING);
        outbound.truncate(MAX_PENDING);
        Ok((inbound, outbound))
    }

    pub(in crate::peer::core) async fn knock_admitted(
        &self,
        peer: &PeerKey,
        request: bool,
    ) -> Result<bool, PeerError> {
        if self.options.knock_store.is_none() || peer == self.key() {
            return Ok(false);
        }
        let state = self.state.lock().await;
        if state.reachability == Reachability::Nobody
            || (request && state.knocks == KnockAudience::Off)
        {
            return Ok(false);
        }
        let mut tx = self.options.store.begin().await?;
        let result = async {
            let snapshot = tx.load(&self.scope([peer])).await?;
            if !snapshot.edges.iter().any(|edge| {
                edge.deleted_at.is_none()
                    && edge.peer_key.as_ref() == Some(peer)
                    && matches!(edge.status, FriendStatus::Accepted | FriendStatus::Allowed)
            }) {
                return Ok(false);
            }
            if request
                && self
                    .is_ignored_identity(tx.as_mut(), peer, self.options.clock.now())
                    .await?
            {
                self.request_suppressed();
                return Ok(false);
            }
            Ok::<_, PeerError>(true)
        }
        .await;
        tx.rollback().await;
        result
    }

    async fn knock_target_allowed(&self, peer: &PeerKey, app: bool) -> Result<bool, PeerError> {
        if app {
            self.app_peer_allowed(peer).await
        } else {
            self.knock_admitted(peer, false).await
        }
    }

    /// swaps a pending inbound knock's shortened message and card for the full ones.
    async fn fill_shortened_knock(
        &self,
        store: &dyn KnockStore,
        id: Uuid,
        message: &str,
        ext: Option<&crate::record::Ext>,
    ) -> Result<(), PeerError> {
        let Some(row) = store.get_knock(id).await? else {
            return Ok(());
        };
        if row.direction != KnockDirection::Inbound || row.status != KnockStatus::Pending {
            return Ok(());
        }
        let mut metadata = row.metadata.unwrap_or_else(|| json!({}));
        match ext
            .and_then(|ext| ext.get_raw(REQUEST_PROFILE_KEY))
            .and_then(ContactProfile::from_request)
        {
            Some(card) => metadata[REQUEST_PROFILE_KEY] = serde_json::to_value(card)?,
            None => {
                if let Some(object) = metadata.as_object_mut() {
                    object.remove(REQUEST_PROFILE_KEY);
                }
            }
        }
        store
            .replace_pending_text(id, message.to_owned(), Some(metadata))
            .await?;
        Ok(())
    }

    /// called only for a sender authenticated by the direct transport, or with `held`: a sealed
    /// copy the relay hub held, opened and checked by this authority, whose device stands in for
    /// the transport. a held copy gets no reply; the applicant learns the outcome directly.
    pub(in crate::peer::core) async fn receive_knock(
        &self,
        from: &PeerKey,
        is_friend: bool,
        device: &PeerKey,
        message: CoreMessage,
        stream: Option<&dyn Stream>,
        held: Option<&Opened>,
    ) -> Result<bool, PeerError> {
        let Some(store) = self.options.knock_store.as_deref() else {
            return Ok(false);
        };
        let _knocks = self.knock_lock.lock().await;
        let proof = match &message {
            CoreMessage::KnockRequest {
                app: Some(_),
                authority,
                ..
            } => authority.as_deref(),
            CoreMessage::KnockRequest {
                authority: Some(_), ..
            } => return Ok(false),
            _ => None,
        };
        let app_identity = match &message {
            CoreMessage::KnockRequest {
                v: 1,
                app: Some(app),
                scope: WireKnockScope::Resource { resource_id, .. },
                ..
            } if app == resource_id => {
                self.resource_knock_identity(from, app, is_friend, device, proof)
                    .await?
            }
            CoreMessage::KnockOutcome { app: Some(_), .. } => {
                if !self.app_peer_allowed(from).await? {
                    return Ok(false);
                }
                None
            }
            _ => {
                if !is_friend
                    || !self
                        .knock_admitted(from, matches!(message, CoreMessage::KnockRequest { .. }))
                        .await?
                {
                    return Ok(false);
                }
                None
            }
        };
        if matches!(&message, CoreMessage::KnockRequest { app: Some(_), .. })
            && app_identity.is_none()
            || held.is_some() && !matches!(&message, CoreMessage::KnockRequest { app: Some(_), .. })
        {
            return Ok(false);
        }
        match message {
            CoreMessage::KnockRequest {
                v: 1,
                node_id,
                knock_id,
                scope,
                message,
                app,
                authority,
                ext,
                ..
            } => {
                let scope = scope.to_store();
                let app_qualified = app.is_some();
                if text(app_identity.as_ref().unwrap_or(from))? != node_id
                    || knock_id.is_empty()
                    || knock_id.encode_utf16().count() > 256
                    || !valid_request_intro(&message)
                    || !valid_scope(&scope)
                {
                    return Ok(false);
                }
                let claim = match (app.as_deref(), app_identity.as_ref()) {
                    (Some(app), Some(identity)) => {
                        let role = match &scope {
                            KnockScope::Resource { requested_role, .. } => *requested_role,
                            _ => None,
                        };
                        if let Some(opened) = held {
                            let intent = &opened.intent;
                            if &intent.applicant != identity
                                || intent.id != knock_id
                                || intent.op != Op::Knock
                                || intent.role != role
                                || &intent.device != device
                                || intent.app != app
                                || &intent.authority != self.key()
                            {
                                return Ok(false);
                            }
                            Some(intent.claim(!opened.shortened))
                        } else {
                            let admission = self.addressed_scope(ext.as_ref(), app);
                            let checked = self.check_intent(
                                ext.as_ref(),
                                Direct {
                                    scope: &admission,
                                    op: Op::Knock,
                                    role,
                                    code: None,
                                    applicant: identity,
                                    device,
                                },
                                &Text {
                                    card: ext
                                        .as_ref()
                                        .and_then(|ext| ext.get_raw(REQUEST_PROFILE_KEY))
                                        .and_then(ContactProfile::from_request),
                                    message: message.clone(),
                                },
                            );
                            match checked {
                                Checked::Absent => None,
                                Checked::Verified(intent) if intent.id == knock_id => {
                                    Some(intent.claim(true))
                                }
                                Checked::Verified(_) | Checked::Refused => return Ok(false),
                            }
                        }
                    }
                    _ => None,
                };
                let mut known = false;
                if let (Some(claim), Some(host)) = (&claim, self.options.resource_host.as_deref()) {
                    if let Some(entry) = host.admission_entry(claim).await? {
                        // one request id, one request: a changed copy under a known id is refused.
                        if entry.fingerprint != claim.fingerprint {
                            return Ok(false);
                        }
                        known = true;
                        if claim.full && !entry.full {
                            // the full text of a request first taken in shortened (D22) replaces
                            // the pending knock's text; the signed intent commits to it.
                            self.fill_shortened_knock(
                                store,
                                inbound_id(&node_id, &knock_id),
                                &message,
                                ext.as_ref(),
                            )
                            .await?;
                            host.record_admission(
                                claim,
                                &entry.outcome,
                                self.options.clock.now().get(),
                            )
                            .await?;
                        }
                        // another copy of a request already taken in adds nothing.
                        if held.is_some() {
                            return Ok(true);
                        }
                    }
                }
                let id = inbound_id(&node_id, &knock_id);
                let existing = store.get_knock(id).await?;
                let app_identity_text = app_identity.as_ref().map(text).transpose()?;
                if let Some(row) = &existing {
                    if row.direction != KnockDirection::Inbound
                        || row.node_id != node_id
                        || wire_id(row) != Some(&knock_id)
                        || row.scope != scope
                        // a held copy may have carried shortened text under the same request.
                        || (!known && row.message != message)
                        || row
                            .metadata
                            .as_ref()
                            .and_then(|value| value["app"].as_str())
                            != app.as_deref()
                    {
                        return Ok(false);
                    }
                } else {
                    if let Some(app) = app.as_deref() {
                        let identity = app_identity_text
                            .as_deref()
                            .ok_or(PeerError::Invalid("resource knock identity is missing"))?;
                        let pending = store.list_pending().await?;
                        if pending
                            .iter()
                            .filter(|row| {
                                row.direction == KnockDirection::Inbound
                                    && row
                                        .metadata
                                        .as_ref()
                                        .and_then(|value| value["app"].as_str())
                                        == Some(app)
                            })
                            .count()
                            >= MAX_PENDING_PER_APP
                            || pending.iter().any(|row| {
                                row.direction == KnockDirection::Inbound
                                    && row
                                        .metadata
                                        .as_ref()
                                        .and_then(|value| value["app"].as_str())
                                        == Some(app)
                                    && row
                                        .metadata
                                        .as_ref()
                                        .and_then(|value| value["identity"].as_str())
                                        == Some(identity)
                                    && row.status == KnockStatus::Pending
                            })
                        {
                            return Ok(false);
                        }
                    }
                }
                let now = self.options.clock.now().get() / 1000;
                if let (Some(app), Some(identity)) = (app.as_deref(), app_identity.as_ref()) {
                    let _directory = self.directory.gate.lock().await;
                    let Some(verified) = self
                        .verified_app_request(identity, device, is_friend, authority.as_deref())
                        .await?
                    else {
                        return Ok(false);
                    };
                    let host = self
                        .options
                        .resource_host
                        .as_deref()
                        .expect("checked above");
                    if (authority.is_some() || device != identity)
                        && !host
                            .register_app_requester(&Resource::app(app), identity, device, now)
                            .await?
                    {
                        return Ok(false);
                    }
                    self.keep_app_request_proof(identity, &verified).await?;
                }
                if existing.is_none() {
                    let mut metadata = json!({
                        "peerWireId": knock_id,
                        "app": app.clone(),
                        "identity": app_identity_text,
                    });
                    if let Some(card) = ext
                        .as_ref()
                        .filter(|_| app_identity.is_some())
                        .and_then(|ext| ext.get_raw(REQUEST_PROFILE_KEY))
                        .and_then(ContactProfile::from_request)
                    {
                        metadata[REQUEST_PROFILE_KEY] = serde_json::to_value(card)?;
                    }
                    // a direct knock's lookup ticket; a relayed one gets no lookup.
                    if let Some(ticket) = ext
                        .as_ref()
                        .filter(|_| app_identity.is_some() && held.is_none())
                        .and_then(|ext| ext.get_raw(MUTUALS_TICKET_KEY))
                        .filter(|ticket| MutualsTicket::read(ticket).is_some())
                    {
                        metadata[MUTUALS_TICKET_KEY] = ticket.clone();
                    }
                    let inserted = store
                        .merge_knock(KnockRecord {
                            id,
                            node_id: node_id.clone(),
                            direction: KnockDirection::Inbound,
                            scope,
                            message,
                            status: KnockStatus::Pending,
                            created_at: now,
                            processed_at: None,
                            processed_by: None,
                            decisions: Vec::new(),
                            metadata: Some(metadata),
                        })
                        .await;
                    match inserted {
                        Ok(true) => {
                            // the knock row dedupes itself by its inbound id, so a crash between
                            // the two writes only loses the conflict check for this request id.
                            if let (Some(claim), Some(host)) =
                                (&claim, self.options.resource_host.as_deref())
                            {
                                host.record_admission(
                                    claim,
                                    "\"pending\"",
                                    self.options.clock.now().get(),
                                )
                                .await?;
                            }
                            self.ask_mutuals(None);
                        }
                        Ok(false) | Err(StoreError::DeletedKnockId | StoreError::Conflict(_)) => {
                            return Ok(false)
                        }
                        Err(error) => return Err(error.into()),
                    }
                    let mut pending: Vec<_> = store
                        .list_pending()
                        .await?
                        .into_iter()
                        .filter(|row| row.direction == KnockDirection::Inbound)
                        .collect();
                    pending.sort_by_key(|row| (std::cmp::Reverse(row.created_at), row.id != id));
                    let (mut total, mut sender, mut overflow) = (0, 0, 0);
                    for row in pending {
                        let same = row.node_id == node_id;
                        if total >= MAX_PENDING || (same && sender >= MAX_PER_FRIEND) {
                            store.delete_knock(row.id).await?;
                            overflow += 1;
                        } else {
                            total += 1;
                            sender += usize::from(same);
                        }
                    }
                    if overflow > 0 {
                        self.knock_overflow(overflow);
                    }
                }
                if !app_qualified && !self.knock_admitted(from, true).await? {
                    return Ok(false);
                }
                let reply = existing
                    .filter(|row| row.status != KnockStatus::Pending)
                    .as_ref()
                    .and_then(outcome)
                    .unwrap_or(CoreMessage::KnockAck {
                        v: 1,
                        knock_id,
                        acker_node_id: text(self.key())?,
                        resource_id: None,
                    });
                if let Some(stream) = stream {
                    stream
                        .send(frame::encode(&FriendzMessage::Core(reply))?)
                        .await?;
                }
            }
            reply @ CoreMessage::KnockOutcome { .. } => {
                let matched = self.apply_knock_outcome(from, &reply).await?;
                return Ok(matched || matches!(reply, CoreMessage::KnockOutcome { app: None, .. }));
            }
            _ => return Ok(false),
        }
        Ok(true)
    }

    fn knock_overflow(&self, count: usize) {
        const CODE: &str = "pending_knocks_full";
        let mut findings = self.findings.lock().unwrap();
        if let Some(finding) = findings.iter_mut().find(|finding| finding.code == CODE) {
            finding.count = Some(finding.count.unwrap_or_default().saturating_add(count));
        } else {
            findings.push(PeerFinding {
                code: CODE,
                detail: "the pending knock list is full; the oldest knocks were ignored".into(),
                count: Some(count),
            });
        }
    }

    async fn apply_knock_outcome(
        &self,
        from: &PeerKey,
        reply: &CoreMessage,
    ) -> Result<bool, PeerError> {
        let Some((id, status)) = decode_requester_knock_outcome_v1(reply) else {
            return Ok(false);
        };
        let Ok(id) = Uuid::parse_str(id) else {
            return Ok(false);
        };
        let outcome = match status {
            "accepted" => KnockStatus::Accepted,
            "declined" => KnockStatus::Denied,
            _ => return Ok(false),
        };
        let Some(store) = self.options.knock_store.as_deref() else {
            return Ok(false);
        };
        let actor = text(from)?;
        let Some(row) = store.get_knock(id).await? else {
            return Ok(false);
        };
        let app = match reply {
            CoreMessage::KnockOutcome { app, .. } => app.as_deref(),
            _ => None,
        };
        let accepted = outcome == KnockStatus::Accepted;
        if row.direction == KnockDirection::Outbound
            && row.status == KnockStatus::Pending
            && row.node_id == actor
            && row
                .metadata
                .as_ref()
                .and_then(|value| value["app"].as_str())
                == app
        {
            store
                .record_decision(
                    id,
                    KnockDecision {
                        by_node_id: actor,
                        outcome,
                        granted_role: None,
                        at: self.options.clock.now().get() / 1000,
                    },
                )
                .await?;
            if accepted {
                if let Some(app) = app {
                    self.accept_app_access(app, from).await?;
                }
            }
            return Ok(true);
        }
        Ok(false)
    }

    async fn exchange_knock(
        &self,
        to: &PeerKey,
        row: &KnockRecord,
    ) -> Result<Option<Exchange>, PeerError> {
        let app = row
            .metadata
            .as_ref()
            .and_then(|value| value["app"].as_str());
        if !self.knock_target_allowed(to, app.is_some()).await?
            || !self
                .active_devices(self.key())
                .await?
                .contains(self.options.signer.key())
        {
            return Ok(None);
        }
        let stream = self.dial_identity(to).await?;
        let (expired, timeout) = tokio::sync::oneshot::channel();
        let at =
            UnixMillis::new(self.options.clock.now().get() + 5_000).map_err(PeerError::Invalid)?;
        let cancel = self.options.clock.schedule(
            at,
            Box::new(move || {
                let _ = expired.send(());
            }),
        );
        let request_id = row.id.to_string();
        let result = tokio::select! {
            result = async {
                {
                    let state = self.state.lock().await;
                    self.announce_devices(&state, to, stream.as_ref()).await?;
                }
                if !self.knock_target_allowed(to, app.is_some()).await? {
                    return Ok(None);
                }
                let request = CoreMessage::KnockRequest {
                    v: 1, knock_id: request_id.clone(), node_id: text(self.key())?, username: None,
                    message: row.message.clone(), scope: WireKnockScope::from_store(row.scope.clone()),
                    app: app.map(str::to_owned),
                    ext: match app {
                        Some(_) => {
                            let mut ext = match self.stored_request(row.metadata.as_ref()) {
                                Some(ext) => ext,
                                None => self.request_profile(to).await?.unwrap_or_default(),
                            };
                            ext.set(MUTUALS_TICKET_KEY, self.mutuals_ticket(to, None).await?);
                            Some(ext)
                        }
                        None => None,
                    },
                    authority: if app.is_some() { self.app_request_proof().await? } else { None },
                };
                stream.send(frame::encode(&FriendzMessage::Core(request))?).await?;
                let to_text = text(to)?;
                while let Some(bytes) = stream.next_frame().await? {
                    if !self.knock_target_allowed(to, app.is_some()).await? || !self.budget_frame(to, &bytes).await {
                        break;
                    }
                    let Ok(frame::WireMessage::Core(reply)) = frame::decode_wire(&bytes) else { continue };
                    match reply.as_ref() {
                        CoreMessage::KnockAck { v: 1, knock_id, acker_node_id, .. }
                            if knock_id == &request_id && acker_node_id == &to_text => return Ok(Some(Exchange::Ack)),
                        CoreMessage::KnockOutcome { status, app: reply_app, .. }
                            if reply_app.as_deref() == app
                                && decode_requester_knock_outcome_v1(&reply).is_some_and(|(id, _)| id == request_id) => {
                                let _knocks = self.knock_lock.lock().await;
                                if self.apply_knock_outcome(to, &reply).await? {
                                    return Ok(Some(Exchange::Outcome(*status)));
                                }
                            }
                        _ => {}
                    }
                }
                Ok(None)
            } => result,
            _ = timeout => Ok(None),
        };
        cancel.cancel();
        stream.close();
        result
    }

    pub(in crate::peer::core) async fn refresh_knocks(
        &self,
        from: &PeerKey,
    ) -> Result<(), PeerError> {
        let Some(store) = self.options.knock_store.as_deref() else {
            return Ok(());
        };
        let from_text = text(from)?;
        for row in store
            .list_pending()
            .await?
            .into_iter()
            .filter(|row| row.direction == KnockDirection::Outbound && row.node_id == from_text)
            .take(MAX_PER_FRIEND)
        {
            if !self.knock_checking.lock().unwrap().insert(row.id) {
                continue;
            }
            let result = self.exchange_knock(from, &row).await;
            self.knock_checking.lock().unwrap().remove(&row.id);
            if matches!(
                result,
                Ok(Some(Exchange::Outcome(
                    KnockStatus::Accepted | KnockStatus::Denied
                )))
            ) {
                self.changed();
            }
        }
        Ok(())
    }
}
