use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    identity::PeerKey,
    record::{Envelope, Enveloped, ExtRegistry, RecordBody, RecordLimits},
    social::{
        authorize, grants_from_records_with_policy, AppGrantBody, AuthorizationDecision,
        AuthorizationPolicy, Caller, DeltaOperation, RecordId, Scope, ScopedVerb, SocialDelta,
        SocialRecord, SocialRecordKind, Verb,
    },
};

use super::super::{AppError, Context, PeerCore, PeerError, PEER_CORE_APP};

#[async_trait]
/// host extension storage. callbacks must not reenter consent or the app-scoped facade.
pub trait AppExtensions: Send + Sync {
    fn registry(&self) -> &ExtRegistry;
    async fn read(&self, namespace: &str) -> Result<Value, PeerError>;
    async fn write(&self, namespace: &str, value: Value) -> Result<(), PeerError>;
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConsentScopes {
    pub read: Vec<Scope>,
    pub write: Vec<Scope>,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ConsentAccess {
    Full,
    ReadOnly,
}

#[derive(Debug, Clone, Serialize)]
pub struct ConsentRequest {
    pub id: String,
    pub app: String,
    pub reason: String,
    pub read: Vec<String>,
    pub write: Vec<String>,
    pub expires: &'static str,
    pub status: &'static str,
    pub relay: bool,
    #[serde(skip)]
    relay_key: Option<PeerKey>,
}

#[derive(Debug, Serialize, thiserror::Error)]
#[serde(untagged)]
pub enum ScopedError {
    #[error("app access denied: {decision:?}")]
    Decision { decision: AuthorizationDecision },
    #[error("app operation {reason}")]
    Failure { reason: &'static str },
}

impl From<PeerError> for ScopedError {
    fn from(_: PeerError) -> Self {
        Self::Failure { reason: "failed" }
    }
}

#[derive(Default)]
pub(in crate::peer::core) struct ConsentState {
    pending: std::sync::Mutex<Vec<(ConsentRequest, Vec<ScopedVerb>)>>,
    operations: tokio::sync::Mutex<()>,
}

impl ConsentState {
    pub(in crate::peer::core) fn requests(&self) -> Vec<ConsentRequest> {
        self.pending
            .lock()
            .unwrap()
            .iter()
            .rev()
            .map(|(view, _)| view.clone())
            .collect()
    }
}

pub struct PeerConsent<'a>(&'a Context);

/// bound by the host to a local app principal, never derived from remote input.
pub struct ScopedPeer<'a> {
    pub(in crate::peer::core) core: &'a PeerCore,
    pub(in crate::peer::core) app: Caller,
}

impl PeerCore {
    pub fn consent(&self) -> PeerConsent<'_> {
        PeerConsent(&self.inner)
    }

    pub fn for_app(&self, app: impl Into<String>) -> ScopedPeer<'_> {
        ScopedPeer {
            core: self,
            app: Caller::new(app),
        }
    }
}

const NOT_FOUND: AppError = AppError::NotFound {
    detail: "consent request not found",
};
const INVALID: AppError = AppError::Failed {
    detail: "invalid app consent",
};
const STORE_FAILED: AppError = AppError::Failed {
    detail: "app consent store failed",
};

fn label(scope: &Scope) -> String {
    match scope {
        Scope::Dataset { name } => name.clone(),
        Scope::ExtNamespace { namespace } => namespace.clone(),
        Scope::Action { name } => name.clone(),
    }
}

impl PeerConsent<'_> {
    pub async fn request(
        &self,
        app: String,
        scopes: ConsentScopes,
        reason: String,
        relay_key: Option<PeerKey>,
    ) -> Result<String, AppError> {
        let ctx = self.0;
        let _changed = ctx.changed_on_return();
        let mut pending = ctx.consent.pending.lock().unwrap();
        let count = scopes.read.len() + scopes.write.len();
        if app == PEER_CORE_APP || count == 0 || count > 64 || reason.encode_utf16().count() > 280 {
            return Err(INVALID);
        }
        if pending.len() >= 256 {
            return Err(AppError::Failed {
                detail: "too many pending consent requests",
            });
        }
        let verbs: Vec<_> = scopes
            .read
            .iter()
            .cloned()
            .map(|scope| ScopedVerb::new(scope, Verb::Read))
            .chain(
                scopes
                    .write
                    .iter()
                    .cloned()
                    .map(|scope| ScopedVerb::new(scope, Verb::Write)),
            )
            .collect();
        let check = AppGrantBody::new(&app, verbs.clone(), ctx.options.clock.now().get(), None);
        check.validate().map_err(|_| INVALID)?;
        if !RecordLimits::DEFAULT.contains(&check) {
            return Err(INVALID);
        }
        let id = ctx.options.ids.next("consent");
        pending.push((
            ConsentRequest {
                id: id.clone(),
                app,
                reason,
                read: scopes.read.iter().map(label).collect(),
                write: scopes.write.iter().map(label).collect(),
                expires: "",
                status: "pending",
                relay: relay_key.is_some(),
                relay_key,
            },
            verbs,
        ));
        Ok(id)
    }

    pub async fn grant(
        &self,
        id: &str,
        access: ConsentAccess,
        expires_at: Option<i64>,
    ) -> Result<(), AppError> {
        let ctx = self.0;
        let _changed = ctx.changed_on_return();
        let _operation = ctx.consent.operations.lock().await;
        let (request, mut verbs) = ctx
            .consent
            .pending
            .lock()
            .unwrap()
            .iter()
            .find(|(view, _)| view.id == id)
            .cloned()
            .ok_or(NOT_FOUND)?;
        let relay_key = request.relay_key.clone();
        if matches!(access, ConsentAccess::ReadOnly) {
            verbs.retain(|entry| entry.verb == Verb::Read);
        }
        if verbs.is_empty() {
            return Err(INVALID);
        }
        let now = ctx.options.clock.now();
        let body = AppGrantBody::new(&request.app, verbs, now.get(), expires_at);
        body.validate().map_err(|_| INVALID)?;
        let envelope =
            Envelope::new(ctx.options.ids.next("app-grant"), now.get()).map_err(|_| INVALID)?;
        let record = SocialRecord::AppGrant(Enveloped::new(envelope, body).map_err(|_| INVALID)?);
        let clear_status = ctx
            .replace_app_grant(&request.app, Some(record))
            .await
            .map_err(|_| STORE_FAILED)?;
        if clear_status {
            super::super::settings::clear_app_status(ctx, &request.app)
                .await
                .map_err(|_| STORE_FAILED)?;
        }
        ctx.consent
            .pending
            .lock()
            .unwrap()
            .retain(|(view, _)| view.id != id);
        if let Some(relay_key) = relay_key {
            if let Some(ctx) = ctx.weak.upgrade() {
                ctx.fire(super::super::timers::Timer::RelayAppBind(
                    request.app,
                    relay_key,
                ));
            }
        }
        Ok(())
    }

    pub async fn decline(&self, id: &str) -> Result<(), AppError> {
        let ctx = self.0;
        let _changed = ctx.changed_on_return();
        let _operation = ctx.consent.operations.lock().await;
        let mut pending = ctx.consent.pending.lock().unwrap();
        let index = pending
            .iter()
            .position(|(view, _)| view.id == id)
            .ok_or(NOT_FOUND)?;
        pending.remove(index);
        Ok(())
    }

    pub async fn revoke(&self, app: &str) -> Result<(), AppError> {
        if app.is_empty() || app == PEER_CORE_APP {
            return Err(INVALID);
        }
        let ctx = self.0;
        let _changed = ctx.changed_on_return();
        let _operation = ctx.consent.operations.lock().await;
        let _ = ctx
            .replace_app_grant(app, None)
            .await
            .map_err(|_| STORE_FAILED)?;
        super::super::settings::clear_app_status(ctx, app)
            .await
            .map_err(|_| STORE_FAILED)
    }

    pub async fn get_activity(&self, app: &str) -> Result<bool, AppError> {
        if app.is_empty() || app == PEER_CORE_APP {
            return Err(INVALID);
        }
        super::super::settings::app_activity(self.0, app)
            .await
            .map_err(|_| STORE_FAILED)
    }

    pub async fn set_activity(&self, app: &str, enabled: bool) -> Result<(), AppError> {
        if app.is_empty() || app == PEER_CORE_APP {
            return Err(INVALID);
        }
        let ctx = self.0;
        let _changed = ctx.changed_on_return();
        let _operation = ctx.consent.operations.lock().await;
        super::super::settings::set_app_activity(ctx, app, enabled)
            .await
            .map_err(|_| STORE_FAILED)
    }
}

impl Context {
    async fn replace_app_grant(
        &self,
        app: &str,
        grant: Option<SocialRecord>,
    ) -> Result<bool, PeerError> {
        let now = self.options.clock.now();
        let mut tx = self.options.store.begin().await?;
        let result = async {
            let snapshot = tx.load(&self.scope([])).await?;
            let clear_status = snapshot.app_grants.iter().any(|row| {
                row.body.app == app
                    && !row.envelope.is_deleted()
                    && (row
                        .body
                        .expires_at
                        .is_some_and(|expires_at| expires_at <= now.get())
                        || !row.body.scopes.iter().any(|entry| {
                            entry.verb == Verb::Write
                                && matches!(
                                    &entry.scope,
                                    Scope::Action { name } if name == "status:write"
                                )
                        }))
            });
            let mut operations = Vec::new();
            for row in snapshot
                .app_grants
                .iter()
                .filter(|row| row.body.app == app && !row.envelope.is_deleted())
            {
                operations.push(DeltaOperation::Tombstone {
                    record_kind: SocialRecordKind::AppGrant,
                    id: RecordId::new(&row.envelope.id).map_err(PeerError::Invalid)?,
                    expected_rev: row.envelope.rev,
                    deleted_at: now,
                });
            }
            if let Some(record) = grant {
                operations.push(DeltaOperation::Upsert { record });
            }
            if !operations.is_empty() {
                tx.apply(SocialDelta {
                    operations,
                    ..Default::default()
                })
                .await?;
            }
            Ok::<_, PeerError>(clear_status)
        }
        .await;
        match result {
            Ok(clear_status) => {
                tx.commit().await?;
                Ok(clear_status)
            }
            Err(error) => {
                tx.rollback().await;
                Err(error)
            }
        }
    }
}

impl ScopedPeer<'_> {
    pub async fn set_status(
        &self,
        status: Option<crate::social::ProfileStatus>,
    ) -> Result<(), ScopedError> {
        let ctx = &self.core.inner;
        ctx.ensure_hydrated().await?;
        let _changed = ctx.changed_on_return();
        let _operation = ctx.consent.operations.lock().await;
        let social = {
            let state = ctx.state.lock().await;
            ctx.read(ctx.scope(state.known.iter())).await?
        };
        self.permit(
            &social.app_grants,
            &Scope::Action {
                name: "status:write".to_owned(),
            },
            Verb::Write,
        )?;
        let status = status
            .map(|status| {
                let value = serde_json::to_value(status)
                    .map_err(|_| ScopedError::Failure { reason: "failed" })?;
                crate::social::validate_status(&value, Some(ctx.options.clock.now().get()))
                    .map_err(|_| ScopedError::Failure { reason: "failed" })
            })
            .transpose()?;
        super::super::settings::set_app_status(ctx, &self.app.app, status)
            .await
            .map_err(|_| ScopedError::Failure {
                reason: "unavailable",
            })
    }

    fn permit(
        &self,
        records: &[Enveloped<AppGrantBody>],
        scope: &Scope,
        verb: Verb,
    ) -> Result<(), ScopedError> {
        let ctx = &self.core.inner;
        if self.app.app == PEER_CORE_APP {
            return Err(ScopedError::Decision {
                decision: AuthorizationDecision::Deny,
            });
        }
        let empty = ExtRegistry::new();
        let registry = ctx
            .options
            .app_extensions
            .as_ref()
            .map_or(&empty, |port| port.registry());
        let mut grants = grants_from_records_with_policy(records, RecordLimits::DEFAULT, registry)
            .map_err(|_| ScopedError::Failure { reason: "failed" })?;
        let now = ctx.options.clock.now().get();
        grants.retain(|grant| grant.expires_at.is_none_or(|expiry| expiry > now));
        let policy = AuthorizationPolicy {
            unlisted: ctx.options.unlisted_apps,
            ..Default::default()
        };
        let decision = authorize(&policy, &grants, registry, &self.app, scope, verb, now);
        match decision {
            AuthorizationDecision::Allow => Ok(()),
            _ => Err(ScopedError::Decision { decision }),
        }
    }

    pub async fn read_dataset(&self, name: &str) -> Result<Value, ScopedError> {
        let core = self.core;
        let ctx = &core.inner;
        ctx.ensure_hydrated().await?;
        let _operation = ctx.consent.operations.lock().await;
        let social = {
            let state = ctx.state.lock().await;
            ctx.read(ctx.scope(state.known.iter())).await?
        };
        self.permit(
            &social.app_grants,
            &Scope::Dataset {
                name: name.to_owned(),
            },
            Verb::Read,
        )?;
        let encoded = match name {
            "profile" => serde_json::to_value(ctx.own_profile().await?),
            "policy" => serde_json::to_value(social.policy),
            "groups" => serde_json::to_value(
                super::super::groups::snapshot(ctx.options.store.as_ref(), ctx.options.clock.now())
                    .await?,
            ),
            "friends" | "contacts" => serde_json::to_value(
                social
                    .edges
                    .iter()
                    .filter(|row| {
                        use crate::friend::FriendStatus::{Accepted, Allowed, Blocked};
                        row.deleted_at.is_none()
                            && if name == "contacts" {
                                row.status != Blocked
                            } else {
                                matches!(row.status, Accepted | Allowed)
                            }
                    })
                    .collect::<Vec<_>>(),
            ),
            "inbox" => {
                let options = crate::inbox::read_model::InboxListOptions {
                    limit: Some(256),
                    ..Default::default()
                };
                serde_json::to_value(core.inbox().list(options).await?)
            }
            _ => {
                return Err(ScopedError::Failure {
                    reason: "unavailable",
                })
            }
        };
        encoded.map_err(|_| ScopedError::Failure { reason: "failed" })
    }

    pub async fn read_ext(&self, namespace: &str) -> Result<Value, ScopedError> {
        let ctx = &self.core.inner;
        let _operation = ctx.consent.operations.lock().await;
        self.extension(namespace, Verb::Read)
            .await?
            .read(namespace)
            .await
            .map_err(Into::into)
    }

    pub async fn write_ext(&self, namespace: &str, value: Value) -> Result<(), ScopedError> {
        let ctx = &self.core.inner;
        let _operation = ctx.consent.operations.lock().await;
        self.extension(namespace, Verb::Write)
            .await?
            .write(namespace, value)
            .await
            .map_err(Into::into)
    }

    async fn extension(
        &self,
        namespace: &str,
        verb: Verb,
    ) -> Result<&dyn AppExtensions, ScopedError> {
        let ctx = &self.core.inner;
        let snapshot = ctx.read(ctx.scope([])).await?;
        self.permit(
            &snapshot.app_grants,
            &Scope::ExtNamespace {
                namespace: namespace.to_owned(),
            },
            verb,
        )?;
        ctx.options
            .app_extensions
            .as_deref()
            .ok_or(ScopedError::Failure {
                reason: "unavailable",
            })
    }
}
