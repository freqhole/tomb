use std::sync::Arc;

use async_trait::async_trait;
use sqlx::{SqliteConnection, SqlitePool};
use tokio::sync::{Mutex, MutexGuard};
use uuid::Uuid;

use crate::{
    account::{
        sqlite::{admin::ensure_other_admin_on, SqliteAccountStore},
        Account, AccountQuery, AccountStore, ManagedAccountStore,
    },
    acl::{
        sqlite::{
            admin_identity_on, direct_standing_on, policy_on, require_app_admin_on,
            SqliteGrantStore, SqliteResourceHost,
        },
        AclEvaluator, AdmissionReceipt, Resource, ResourceHost, Role,
    },
    api::knocks::{KnockApi, KnockEvents},
    error::StoreError,
    group::sqlite::SqliteGroupStore,
    identity::{lookup::active_identity_for_device, sqlite::SqliteIdentityStore, PeerKey},
    invite::{code::generate_word_code, sqlite::SqliteInviteStore, ManagedInviteStore},
    knock::{
        sqlite::{record_resource_receipt_on, resource_knock_on, SqliteKnockStore},
        KnockDecision, KnockStatus, StrongAuthorizer,
    },
    lychgate_admin::resource::{
        account_error, request_store_error, AdminError, AdminKnockStore, AdminMemberEdit,
        AdminRequestExpiry, AdminResource, AdminResourceKind, AdminSharedApp, LocalAdminAuthority,
        LocalAdminSession,
    },
    peer::{Clock, PeerOptions},
};

/// one binding per host, shared by its peers. the owned resources are supplied
/// by host composition, never by discovery registrations.
pub struct SqliteAdminAuthority {
    pool: SqlitePool,
    resources: Vec<AdminResource>,
    clock: Arc<dyn Clock>,
    events: Arc<dyn KnockEvents>,
    strong: Option<Arc<dyn StrongAuthorizer>>,
    words: Vec<String>,
    accounts: SqliteAccountStore,
    identities: SqliteIdentityStore,
    evaluator: AclEvaluator,
    knocks: Arc<SqliteKnockStore>,
    invites: SqliteInviteStore,
    admission: Arc<SqliteResourceHost>,
    lock: Arc<Mutex<()>>,
}

impl SqliteAdminAuthority {
    pub fn new(
        pool: SqlitePool,
        resources: Vec<AdminResource>,
        clock: Arc<dyn Clock>,
        events: Arc<dyn KnockEvents>,
        strong: Option<Arc<dyn StrongAuthorizer>>,
        words: Vec<String>,
    ) -> Self {
        Self {
            accounts: SqliteAccountStore::new(pool.clone()),
            identities: SqliteIdentityStore::new(pool.clone()),
            evaluator: AclEvaluator::new(
                Arc::new(SqliteGrantStore::new(pool.clone())),
                Arc::new(SqliteGroupStore::new(pool.clone())),
            ),
            knocks: Arc::new(SqliteKnockStore::new(pool.clone())),
            invites: SqliteInviteStore::new(pool.clone()),
            admission: Arc::new(SqliteResourceHost::new(pool.clone())),
            lock: Arc::new(Mutex::new(())),
            pool,
            resources,
            clock,
            events,
            strong,
            words,
        }
    }

    pub fn admission(&self) -> Arc<SqliteResourceHost> {
        self.admission.clone()
    }

    /// shared with the resource's operation commits so revocation cannot race a stale grant.
    pub fn commit_lock(&self) -> Arc<Mutex<()>> {
        self.lock.clone()
    }

    /// attach the same authority and request store to the peer's local facade
    /// and inbound knock path.
    pub fn bind(self: &Arc<Self>, options: &mut PeerOptions) {
        options.admin_authority = Some(self.clone());
        options.resource_host = Some(self.admission.clone());
        options.knock_store = Some(self.knocks.clone());
    }
}

struct Session<'a> {
    host: &'a SqliteAdminAuthority,
    _guard: MutexGuard<'a, ()>,
    device: PeerKey,
    bound_identity: PeerKey,
    actor: Uuid,
    resource: Resource,
}

#[async_trait]
impl LocalAdminAuthority for SqliteAdminAuthority {
    fn resources(&self) -> &[AdminResource] {
        &self.resources
    }

    async fn acquire(
        &self,
        resource: &AdminResource,
        device: &PeerKey,
    ) -> Result<Option<Box<dyn LocalAdminSession + '_>>, AdminError> {
        self.acquire_for_identity(resource, device, device).await
    }

    async fn acquire_for_identity(
        &self,
        resource: &AdminResource,
        device: &PeerKey,
        identity: &PeerKey,
    ) -> Result<Option<Box<dyn LocalAdminSession + '_>>, AdminError> {
        if !self.resources.contains(resource) {
            return Ok(None);
        }
        let guard = self.lock.lock().await;
        let resource = match resource.kind {
            AdminResourceKind::App => {
                let resource = Resource::app(&resource.id);
                match self.admission.policy(&resource).await {
                    Ok(_) => resource,
                    Err(StoreError::NotFound) => return Ok(None),
                    Err(error) => return Err(failed(error)),
                }
            }
            AdminResourceKind::Hub => Resource::instance(),
        };
        let actor = {
            let mut connection = self.pool.acquire().await.map_err(failed)?;
            match admin_identity_on(&mut connection, identity, device).await {
                Ok(actor) => actor,
                Err(StoreError::NotFound) => return Ok(None),
                Err(error) => return Err(failed(error)),
            }
        };
        Ok(Some(Box::new(Session {
            host: self,
            _guard: guard,
            device: device.clone(),
            bound_identity: identity.clone(),
            actor,
            resource,
        })))
    }
}

fn failed(_error: impl std::fmt::Display) -> AdminError {
    tracing::warn!(
        code = "admin.sqlite_failed",
        "resource administration failed"
    );
    AdminError::Failed
}

#[derive(sqlx::FromRow)]
struct MemberRow {
    id: String,
    username: String,
    role: String,
    created_at: i64,
    deleted_at: Option<i64>,
    identity_deleted_at: Option<i64>,
    expires_at: Option<i64>,
}

impl MemberRow {
    fn account(self) -> Result<Account, AdminError> {
        Ok(Account {
            id: Uuid::parse_str(&self.id).map_err(failed)?,
            username: self.username,
            role: Role::parse(&self.role).ok_or_else(|| failed("invalid stored member role"))?,
            created_at: self.created_at,
            deleted_at: self.deleted_at,
            metadata: None,
        })
    }
}

const MEMBER_ROWS: &str = "SELECT i.id, COALESCE((
        SELECT p.display_name FROM device_nodez d JOIN peerz p ON p.node_id = d.node_id
        WHERE d.identity_id = i.id AND d.deleted_at IS NULL AND NULLIF(p.display_name, '') IS NOT NULL
        ORDER BY p.last_seen DESC, d.node_id LIMIT 1
    ), i.username, i.id) AS username, g.role,
    i.created_at, COALESCE(i.deleted_at, g.removed_at) AS deleted_at,
    i.deleted_at AS identity_deleted_at, g.expires_at
    FROM role_grantz g JOIN identityz i ON i.id = g.subject_id
    WHERE g.subject_kind = 'identity' AND g.resource_kind = ?1 AND g.resource_id = ?2";

async fn member_on(
    connection: &mut SqliteConnection,
    resource: &Resource,
    id: Uuid,
) -> Result<Option<MemberRow>, AdminError> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!("{MEMBER_ROWS} AND i.id = ?3")))
        .bind(&resource.kind)
        .bind(&resource.id)
        .bind(id.to_string())
        .fetch_optional(connection)
        .await
        .map_err(failed)
}

#[async_trait]
impl LocalAdminSession for Session<'_> {
    fn identity(&self) -> &PeerKey {
        &self.device
    }

    fn resource_kind(&self) -> AdminResourceKind {
        if self.resource.kind == "instance" {
            AdminResourceKind::Hub
        } else {
            AdminResourceKind::App
        }
    }

    fn account_id(&self) -> Uuid {
        self.actor
    }

    async fn role_of(&self, device: &PeerKey) -> Result<Option<Role>, AdminError> {
        if device != &self.device {
            return Ok(None);
        }
        {
            let mut connection = self.host.pool.acquire().await.map_err(failed)?;
            match admin_identity_on(&mut connection, &self.bound_identity, device).await {
                Ok(actor) if actor == self.actor => {}
                Ok(_) | Err(StoreError::NotFound) => return Ok(None),
                Err(error) => return Err(failed(error)),
            }
        }
        let now = self.host.clock.now().get().div_euclid(1000);
        self.host
            .evaluator
            .effective_role(self.actor, &self.resource, &[], now, None)
            .await
            .map_err(failed)
    }

    fn accounts(&self) -> &dyn ManagedAccountStore {
        &self.host.accounts
    }

    async fn shared_apps(
        &self,
        identity: &PeerKey,
    ) -> Result<Option<Vec<AdminSharedApp>>, AdminError> {
        let node = identity.canonical_text().map_err(failed)?;
        let Some(requester) = active_identity_for_device(&self.host.identities, &node)
            .await
            .map_err(failed)?
        else {
            return Ok(None);
        };
        let now = self.host.clock.now().get().div_euclid(1000);
        let mut shared = Vec::new();
        for app in &self.host.resources {
            if app.kind != AdminResourceKind::App || Resource::app(&app.id) == self.resource {
                continue;
            }
            let resource = Resource::app(&app.id);
            match self.host.admission.policy(&resource).await {
                Ok(_) => {}
                Err(StoreError::NotFound) => continue,
                Err(error) => return Err(failed(error)),
            }
            let mut tx = self.host.pool.begin().await.map_err(failed)?;
            let live = |grant: &crate::acl::RoleGrant| {
                grant.removed_at.is_none() && grant.expires_at.is_none_or(|at| at > now)
            };
            let actor = direct_standing_on(&mut tx, self.actor, &resource)
                .await
                .map_err(failed)?;
            if actor.is_some_and(|grant| live(&grant) && grant.role.is_admin()) {
                if let Some(grant) = direct_standing_on(&mut tx, requester.id, &resource)
                    .await
                    .map_err(failed)?
                    .filter(|grant| live(grant) && grant.role != Role::Blocked)
                {
                    shared.push(AdminSharedApp::new(app.id.clone(), grant.role));
                }
            }
            tx.commit().await.map_err(failed)?;
        }
        shared.sort_unstable_by(|a, b| a.app.cmp(&b.app));
        shared.dedup_by(|a, b| a.app == b.app);
        Ok(Some(shared))
    }

    async fn member(&self, id: Uuid) -> Result<Option<Account>, AdminError> {
        if self.resource.kind == "instance" {
            return self.host.accounts.get(id).await.map_err(failed);
        }
        let mut connection = self.host.pool.acquire().await.map_err(failed)?;
        member_on(&mut connection, &self.resource, id)
            .await?
            .map(MemberRow::account)
            .transpose()
    }

    async fn members(&self, query: &AccountQuery) -> Result<Vec<Account>, AdminError> {
        if self.resource.kind == "instance" {
            return self
                .accounts()
                .list_as(self.actor, query)
                .await
                .map_err(account_error);
        }
        let rows: Vec<MemberRow> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "{MEMBER_ROWS} AND (?3 OR (i.deleted_at IS NULL AND g.removed_at IS NULL))
            AND (?4 IS NULL OR (g.role = ?4 AND g.expires_at IS NULL))
            ORDER BY i.created_at DESC, i.id LIMIT ?5 OFFSET ?6"
        )))
        .bind(&self.resource.kind)
        .bind(&self.resource.id)
        .bind(query.include_deleted)
        .bind(query.role.map(|role| role.as_str()))
        .bind(i64::from(query.limit.unwrap_or(50)))
        .bind(i64::from(query.offset.unwrap_or(0)))
        .fetch_all(&self.host.pool)
        .await
        .map_err(failed)?;
        rows.into_iter().map(MemberRow::account).collect()
    }

    async fn edit_member(
        &self,
        target: &Account,
        edit: AdminMemberEdit,
        now: i64,
    ) -> Result<(), AdminError> {
        self.edit_member_on(Some(target), edit, now).await
    }

    async fn leave_app(&self, now: i64) -> Result<(), AdminError> {
        if self.resource.kind != "app" {
            return Err(AdminError::NotImplemented);
        }
        self.edit_member_on(None, AdminMemberEdit::Remove, now)
            .await
    }

    fn knocks(&self) -> KnockApi<'_, dyn AdminKnockStore + '_> {
        KnockApi {
            knocks: self.host.knocks.as_ref(),
            default_role: Role::Member,
            events: self.host.events.as_ref(),
            retry_after_seconds: 1,
        }
    }

    fn resource_host(&self) -> Option<&dyn ResourceHost> {
        Some(self.host.admission.as_ref())
    }

    async fn admit_app_request(
        &self,
        resource: &Resource,
        requester: &PeerKey,
        role: Role,
        expires_at: Option<i64>,
        receipt: AdmissionReceipt,
    ) -> Result<(), AdminError> {
        if resource != &self.resource
            || self.device.canonical_text().map_err(failed)? != receipt.by_node_id
        {
            return Err(AdminError::NotAdmin);
        }
        self.host
            .admission
            .admit_checked(
                resource,
                requester,
                role,
                expires_at,
                receipt,
                Some((&self.bound_identity, &self.device, self.actor)),
            )
            .await
            .map(|_| ())
            .map_err(request_store_error)
    }

    async fn deny_app_request(
        &self,
        id: Uuid,
        mut decision: KnockDecision,
    ) -> Result<(), AdminError> {
        if self.resource.kind != "app"
            || decision.outcome != KnockStatus::Denied
            || self.device.canonical_text().map_err(failed)? != decision.by_node_id
        {
            return Err(AdminError::NotAdmin);
        }
        let mut tx = self
            .host
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(failed)?;
        decision.at = decision
            .at
            .max(self.host.clock.now().get().div_euclid(1000));
        policy_on(&mut tx, &self.resource)
            .await
            .map_err(request_store_error)?;
        require_app_admin_on(
            &mut tx,
            &self.resource,
            (&self.bound_identity, &self.device, self.actor),
            decision.at,
        )
        .await
        .map_err(request_store_error)?;
        if !resource_knock_on(&mut tx, id)
            .await
            .map_err(request_store_error)?
            .is_some_and(|row| {
                row.status == KnockStatus::Pending && row.app_request(&self.resource.id)
            })
        {
            return Err(AdminError::NotFound);
        }
        record_resource_receipt_on(&mut tx, id, &decision)
            .await
            .map_err(request_store_error)?;
        tx.commit().await.map_err(failed)
    }

    fn invites(&self) -> &dyn ManagedInviteStore {
        &self.host.invites
    }

    fn request_expiry(&self) -> Result<AdminRequestExpiry, AdminError> {
        if self.resource.kind == "app" {
            Ok(AdminRequestExpiry::Absolute)
        } else {
            Err(AdminError::NotImplemented)
        }
    }

    fn new_invite_codes(&self, word_count: usize, count: u32) -> Result<Vec<String>, AdminError> {
        (0..count)
            .map(|_| generate_word_code(&self.host.words, word_count).map_err(failed))
            .collect()
    }

    fn strong_authorizer(&self) -> Option<&dyn StrongAuthorizer> {
        self.host.strong.as_deref()
    }
}

impl Session<'_> {
    async fn edit_member_on(
        &self,
        target: Option<&Account>,
        edit: AdminMemberEdit,
        now: i64,
    ) -> Result<(), AdminError> {
        use AdminMemberEdit::*;

        let mut tx = self
            .host
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(failed)?;
        let now = now.max(self.host.clock.now().get().div_euclid(1000));
        let node = self
            .device
            .canonical_text()
            .map_err(|_| AdminError::NotAdmin)?;
        match admin_identity_on(&mut tx, &self.bound_identity, &self.device).await {
            Ok(actor) if actor == self.actor => {}
            Ok(_) | Err(StoreError::NotFound) => return Err(AdminError::NotAdmin),
            Err(error) => return Err(failed(error)),
        }
        let actor = member_on(&mut tx, &self.resource, self.actor).await?;
        let (id, current) = if let Some(target) = target {
            if !actor.is_some_and(|row| {
                row.deleted_at.is_none()
                    && row.expires_at.is_none_or(|at| at > now)
                    && Role::parse(&row.role).is_some_and(|role| role.is_admin())
            }) {
                return Err(AdminError::NotAdmin);
            }
            (
                target.id,
                member_on(&mut tx, &self.resource, target.id)
                    .await?
                    .ok_or(AdminError::NotFound)?,
            )
        } else {
            policy_on(&mut tx, &self.resource).await.map_err(failed)?;
            (self.actor, actor.ok_or(AdminError::NotFound)?)
        };
        if current.role == Role::Root.as_str() {
            return Err(AdminError::RootProtected);
        }
        if self.resource.kind != "instance" && current.identity_deleted_at.is_some() {
            return Err(AdminError::NotFound);
        }
        if let Some(target) = target {
            if current.role != target.role.as_str() || current.deleted_at != target.deleted_at {
                return Err(AdminError::Failed);
            }
        } else {
            if !Role::parse(&current.role).is_some_and(|role| role.is_assignable()) {
                return Err(AdminError::NotFound);
            }
            if current.deleted_at.is_some() {
                return Ok(());
            }
            if current.expires_at.is_some_and(|at| at <= now) {
                return Err(AdminError::NotFound);
            }
        }
        if current.role == Role::Admin.as_str()
            && current.deleted_at.is_none()
            && (current.expires_at.is_none() || target.is_none())
            && matches!(edit, ChangeRole(_) | Remove)
        {
            ensure_other_admin_on(&mut tx, &self.resource, id)
                .await
                .map_err(account_error)?;
        }
        if self.resource.kind == "instance" && !matches!(edit, ChangeRole(_)) {
            sqlx::query("UPDATE identityz SET deleted_at = ?1 WHERE id = ?2")
                .bind(matches!(edit, Remove).then_some(now))
                .bind(id.to_string())
                .execute(&mut *tx)
                .await
                .map_err(failed)?;
        } else if let ChangeRole(role) = edit {
            sqlx::query("UPDATE role_grantz SET role = ?4, granted_by = ?5, granted_at = ?6,
                expires_at = CASE WHEN ?4 IN ('blocked', 'admin') THEN NULL ELSE expires_at END
                WHERE resource_kind = ?1 AND resource_id = ?2 AND subject_id = ?3 AND subject_kind = 'identity'")
                .bind(&self.resource.kind).bind(&self.resource.id).bind(id.to_string())
                .bind(role.as_str()).bind(node).bind(now)
                .execute(&mut *tx).await.map_err(failed)?;
        } else {
            sqlx::query(
                "UPDATE role_grantz SET removed_at = ?4 WHERE resource_kind = ?1
                AND resource_id = ?2 AND subject_id = ?3 AND subject_kind = 'identity'",
            )
            .bind(&self.resource.kind)
            .bind(&self.resource.id)
            .bind(id.to_string())
            .bind(matches!(edit, Remove).then_some(now))
            .execute(&mut *tx)
            .await
            .map_err(failed)?;
        }
        tx.commit().await.map_err(failed)
    }
}
