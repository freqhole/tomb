//! app-membership codes: the resource admin's operations and the invitee's
//! inspect and redeem. every query is scoped to `code_type = 'app-membership'`
//! and one resource, so hub invites and account-link codes never match here
//! (and the hub queries match `resource IS NULL` only). codes never appear in
//! errors or logs.

use sqlx::{SqliteConnection, SqlitePool};
use uuid::Uuid;

use super::super::store::{
    AppInviteAnswer, AppInviteStatus, InviteCode, InviteCodeType, InviteManagementError,
    NewResourceInvite,
};
use super::{admission, create_on, InviteRow};
use crate::acl::sqlite::{
    admit_on, app_identity_on, direct_standing_on, identity_id_on, policy_on,
    register_app_identity_on, remember_admitted_name_on,
};
use crate::acl::AdmissionClaim;
use crate::acl::{Resource, Role};
use crate::error::StoreError;
use crate::identity::PeerKey;
use crate::invite::policy::InviteAvailability;
use crate::knock::{KnockDecision, KnockStatus};
use crate::relay::admission::ledger::{decide, Entry, Step};
use crate::social::ContactProfile;

const APP: &str = "app-membership";

pub(crate) async fn notifications(
    pool: &SqlitePool,
    reader: &PeerKey,
    now: i64,
) -> Result<Vec<crate::invite::InviteJoinNotification>, StoreError> {
    let mut tx = pool.begin().await?;
    let reader = match identity_id_on(&mut tx, reader).await {
        Ok(reader) => reader,
        Err(StoreError::NotFound) => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let rows = super::notifications::list_on(&mut tx, &reader.to_string(), now).await?;
    tx.commit().await?;
    Ok(rows)
}

/// how a resource is stored in `invite_codez.resource`.
pub(super) fn resource_text(resource: &Resource) -> String {
    format!("{}:{}", resource.kind, resource.id)
}

/// the shape every app-membership code has: 16 to 128 url-safe characters.
pub(crate) fn valid_code(code: &str) -> bool {
    (16..=128).contains(&code.len())
        && code
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

/// an invite never grants admin, root or blocked.
fn grantable(role: Role) -> bool {
    role.is_assignable() && !role.is_admin()
}

fn store(error: sqlx::Error) -> InviteManagementError {
    InviteManagementError::Store(error.into())
}

/// the actor holds a live, direct admin grant on exactly this resource.
async fn resource_admin_on(
    connection: &mut SqliteConnection,
    actor: Uuid,
    resource: &Resource,
    now: i64,
) -> Result<(), InviteManagementError> {
    if resource.kind == "instance" || resource.id.is_empty() {
        return Err(InviteManagementError::NotAuthorized);
    }
    let active: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM identityz WHERE id = ?1 AND deleted_at IS NULL)",
    )
    .bind(actor.to_string())
    .fetch_one(&mut *connection)
    .await
    .map_err(store)?;
    let admin = direct_standing_on(connection, actor, resource)
        .await?
        .is_some_and(|row| {
            row.role.is_admin()
                && row.removed_at.is_none()
                && row.expires_at.is_none_or(|at| at > now)
        });
    if !active || !admin {
        return Err(InviteManagementError::NotAuthorized);
    }
    Ok(())
}

async fn find_on(
    connection: &mut SqliteConnection,
    resource: &Resource,
    code: &str,
) -> Result<Option<InviteCode>, StoreError> {
    let row: Option<InviteRow> = sqlx::query_as(
        r#"
        SELECT id, code, code_type, grants_role, link_for_user_id, link_expires_at,
               created_at, used_at, used_by, is_active, max_uses, use_count, resource, recipient
        FROM invite_codez WHERE code = ?1 AND code_type = ?2 AND resource = ?3
        "#,
    )
    .bind(code)
    .bind(APP)
    .bind(resource_text(resource))
    .fetch_optional(connection)
    .await?;
    row.map(TryInto::try_into).transpose()
}

pub(super) async fn create(
    pool: &SqlitePool,
    actor: Uuid,
    resource: &Resource,
    invite: &NewResourceInvite,
    codes: &[String],
    now: i64,
) -> Result<Vec<InviteCode>, InviteManagementError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await.map_err(store)?;
    resource_admin_on(&mut tx, actor, resource, now).await?;
    if !grantable(invite.grants_role) {
        return Err(InviteManagementError::RootNotGrantable);
    }
    let recipient = match invite.recipient.as_deref() {
        Some(text) => Some(
            PeerKey::parse(text)
                .ok()
                .and_then(|key| key.canonical_text().ok())
                .filter(|canonical| canonical == text)
                .ok_or(InviteManagementError::InvalidLinkTarget)?,
        ),
        None => None,
    };
    if invite.expires_hours.is_some_and(|hours| hours <= 0)
        || codes.iter().any(|code| !valid_code(code))
    {
        return Err(InviteManagementError::Store(StoreError::Conflict(
            "invalid app invite options".to_string(),
        )));
    }
    let max_uses = if recipient.is_some() {
        1
    } else {
        invite.max_uses
    };
    let mut created = Vec::with_capacity(codes.len());
    for code in codes {
        let row = InviteCode {
            id: Uuid::new_v4(),
            code: code.clone(),
            code_type: InviteCodeType::AppMembership,
            grants_role: invite.grants_role,
            link_for_user_id: None,
            link_expires_at: invite
                .expires_hours
                .map(|hours| now.saturating_add(hours.saturating_mul(3600))),
            created_at: now,
            used_at: None,
            used_by: None,
            is_active: true,
            max_uses,
            use_count: 0,
            resource: Some(resource.clone()),
            recipient: recipient.clone(),
        };
        // the generic conflict message names the code; keep it out of errors.
        let written = create_on(&mut tx, &row)
            .await
            .map_err(|error| match error {
                StoreError::Conflict(_) => {
                    StoreError::Conflict("invite code already exists".into())
                }
                other => other,
            })?;
        created.push(written);
    }
    tx.commit().await.map_err(store)?;
    Ok(created)
}

pub(super) async fn list(
    pool: &SqlitePool,
    actor: Uuid,
    resource: &Resource,
    now: i64,
) -> Result<Vec<InviteCode>, InviteManagementError> {
    let mut tx = pool.begin().await.map_err(store)?;
    resource_admin_on(&mut tx, actor, resource, now).await?;
    let rows: Vec<InviteRow> = sqlx::query_as(
        r#"
        SELECT id, code, code_type, grants_role, link_for_user_id, link_expires_at,
               created_at, used_at, used_by, is_active, max_uses, use_count, resource, recipient
        FROM invite_codez WHERE code_type = ?1 AND resource = ?2
        ORDER BY created_at DESC, id
        "#,
    )
    .bind(APP)
    .bind(resource_text(resource))
    .fetch_all(&mut *tx)
    .await
    .map_err(store)?;
    tx.commit().await.map_err(store)?;
    Ok(rows
        .into_iter()
        .map(TryInto::try_into)
        .collect::<Result<_, StoreError>>()?)
}

pub(super) async fn deactivate(
    pool: &SqlitePool,
    actor: Uuid,
    resource: &Resource,
    code: &str,
    now: i64,
) -> Result<(), InviteManagementError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await.map_err(store)?;
    resource_admin_on(&mut tx, actor, resource, now).await?;
    let affected = sqlx::query(
        "UPDATE invite_codez SET is_active = 0 WHERE code = ?1 AND code_type = ?2 AND resource = ?3",
    )
    .bind(code)
    .bind(APP)
    .bind(resource_text(resource))
    .execute(&mut *tx)
    .await
    .map_err(store)?
    .rows_affected();
    if affected == 0 {
        return Err(InviteManagementError::InviteNotFound);
    }
    tx.commit().await.map_err(store)
}

pub(super) async fn update_role(
    pool: &SqlitePool,
    actor: Uuid,
    resource: &Resource,
    code: &str,
    role: Role,
    now: i64,
) -> Result<InviteCode, InviteManagementError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await.map_err(store)?;
    resource_admin_on(&mut tx, actor, resource, now).await?;
    if !grantable(role) {
        return Err(InviteManagementError::RootNotGrantable);
    }
    let current = find_on(&mut tx, resource, code)
        .await?
        .ok_or(InviteManagementError::InviteNotFound)?;
    match current.availability(now) {
        InviteAvailability::Available if current.use_count == 0 && current.used_at.is_none() => {}
        InviteAvailability::Available => {
            return Err(InviteManagementError::Unavailable(
                InviteAvailability::Exhausted,
            ))
        }
        unavailable => return Err(InviteManagementError::Unavailable(unavailable)),
    }
    sqlx::query("UPDATE invite_codez SET grants_role = ?1 WHERE id = ?2 AND use_count = 0")
        .bind(role.as_str())
        .bind(current.id.to_string())
        .execute(&mut *tx)
        .await
        .map_err(store)?;
    let updated = find_on(&mut tx, resource, code)
        .await?
        .ok_or(InviteManagementError::InviteNotFound)?;
    tx.commit().await.map_err(store)?;
    Ok(updated)
}

/// read only: where `code` stands for `caller`. never writes.
pub(crate) async fn inspect(
    pool: &SqlitePool,
    resource: &Resource,
    code: &str,
    caller: &PeerKey,
    now: i64,
) -> Result<AppInviteAnswer, StoreError> {
    let mut tx = pool.begin().await?;
    let answer = answer_on(&mut tx, resource, code, caller, None, now).await;
    tx.rollback().await?;
    answer
}

/// redeem `code` for `caller`: everything commits together or nothing does.
/// a verified caller with no identity row is added, unnamed, in the same
/// transaction as the grant.
pub(crate) async fn redeem(
    pool: &SqlitePool,
    resource: &Resource,
    code: &str,
    caller: &PeerKey,
    device: Option<&PeerKey>,
    profile: Option<&ContactProfile>,
    now: i64,
) -> Result<AppInviteAnswer, StoreError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let answer = answer_on(
        &mut tx,
        resource,
        code,
        caller,
        Some(Redemption { device, profile }),
        now,
    )
    .await?;
    tx.commit().await?;
    Ok(answer)
}

/// redeem under a signed request: see `ResourceHost::redeem_invite_once`. only a `joined`
/// answer is saved; a refusal creates no admission state and a retry is decided afresh.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn redeem_once(
    pool: &SqlitePool,
    resource: &Resource,
    code: &str,
    caller: &PeerKey,
    device: Option<&PeerKey>,
    profile: Option<&ContactProfile>,
    claim: &AdmissionClaim,
    now: i64,
) -> Result<AppInviteAnswer, StoreError> {
    let now_ms = now.saturating_mul(1000);
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let saved = admission::entry_on(&mut tx, claim)
        .await?
        .map(|entry| Entry {
            fingerprint: entry.fingerprint,
            full: entry.full,
            outcome: entry.outcome,
        });
    let step = decide(
        saved.as_ref(),
        &claim.fingerprint,
        u64::try_from(claim.deadline_ms).unwrap_or_default(),
        claim.full,
        u64::try_from(now_ms).unwrap_or_default(),
    );
    let answer = match step {
        Step::Conflict | Step::Expired => return Ok(AppInviteAnswer::unavailable()),
        Step::Reuse(_) | Step::Enrich(_) => {
            // the saved outcome is `joined`; hand it back only while the caller still has it.
            let answer = answer_on(&mut tx, resource, code, caller, None, now).await?;
            if answer.status != AppInviteStatus::Joined {
                return Ok(AppInviteAnswer::unavailable());
            }
            if matches!(step, Step::Enrich(_)) {
                admission::record_on(&mut tx, claim, JOINED, now_ms).await?;
            }
            answer
        }
        Step::Apply { .. } => {
            let answer = answer_on(
                &mut tx,
                resource,
                code,
                caller,
                Some(Redemption { device, profile }),
                now,
            )
            .await?;
            if answer.status == AppInviteStatus::Joined {
                admission::record_on(&mut tx, claim, JOINED, now_ms).await?;
            }
            answer
        }
    };
    tx.commit().await?;
    Ok(answer)
}

const JOINED: &str = "\"joined\"";

struct Redemption<'a> {
    device: Option<&'a PeerKey>,
    profile: Option<&'a ContactProfile>,
}

async fn answer_on(
    connection: &mut SqliteConnection,
    resource: &Resource,
    code: &str,
    caller: &PeerKey,
    redemption: Option<Redemption<'_>>,
    now: i64,
) -> Result<AppInviteAnswer, StoreError> {
    let device = redemption.as_ref().and_then(|request| request.device);
    let unavailable = Ok(AppInviteAnswer::unavailable());
    let Ok(caller_text) = caller.canonical_text() else {
        return unavailable;
    };
    if resource.kind == "instance" || !valid_code(code) {
        return unavailable;
    }
    match policy_on(connection, resource).await {
        Ok(_) => {}
        Err(StoreError::NotFound) => return unavailable,
        Err(error) => return Err(error),
    }
    // `None` is a verified caller this authority has never seen. a key with
    // any device row (a removed device, a deleted identity) never comes back
    // through an invite.
    let identity_id = match app_identity_on(connection, caller).await {
        Ok(id) => id,
        Err(StoreError::NotFound) => return unavailable,
        Err(error) => return Err(error),
    };
    if let Some(device) = device.filter(|device| *device != caller) {
        match app_identity_on(connection, device).await {
            Ok(None) => {}
            Ok(id) if id == identity_id => {}
            Ok(_) | Err(StoreError::NotFound) => return unavailable,
            Err(error) => return Err(error),
        }
    }
    let Some(invite) = find_on(connection, resource, code).await? else {
        return unavailable;
    };
    // a row that somehow grants admin, root or blocked never redeems.
    if !grantable(invite.grants_role) {
        return unavailable;
    }
    if invite
        .recipient
        .as_deref()
        .is_some_and(|recipient| recipient != caller_text)
    {
        return unavailable;
    }
    let standing = match identity_id {
        Some(id) => direct_standing_on(connection, id, resource).await?,
        None => None,
    };
    if standing
        .as_ref()
        .is_some_and(|grant| grant.role == Role::Blocked || grant.removed_at.is_some())
    {
        return unavailable;
    }
    let bound = invite.recipient.is_some();
    // already admitted at least this high: nothing to consume. this is also
    // the answer a retry gets after a lost redeem response.
    if let Some(live) = standing.filter(|grant| {
        grant.expires_at.is_none_or(|at| at > now) && grant.role >= invite.grants_role
    }) {
        if let Some(device) = device {
            register_app_identity_on(connection, caller, device, now).await?;
        }
        return Ok(AppInviteAnswer {
            status: AppInviteStatus::Joined,
            role: Some(live.role),
            expires_at: None,
            bound,
        });
    }
    let status = AppInviteStatus::from(invite.availability(now));
    let answer = AppInviteAnswer {
        status,
        role: Some(invite.grants_role),
        expires_at: invite.link_expires_at,
        bound,
    };
    let Some(redemption) = redemption.filter(|_| status == AppInviteStatus::Available) else {
        return Ok(answer);
    };
    let identity_id = match (identity_id, device) {
        (Some(id), None) => id,
        (_, device) => {
            register_app_identity_on(connection, caller, device.unwrap_or(caller), now).await?
        }
    };
    let by = format!("invite:{}", invite.id);
    let consumed = sqlx::query(
        r#"
        UPDATE invite_codez
        SET use_count = use_count + 1, used_at = COALESCE(used_at, ?1)
        WHERE id = ?2
          AND is_active = 1
          AND (max_uses <= 0 OR use_count < max_uses)
          AND (link_expires_at IS NULL OR link_expires_at >= ?1)
        "#,
    )
    .bind(now)
    .bind(invite.id.to_string())
    .execute(&mut *connection)
    .await?
    .rows_affected();
    if consumed != 1 {
        return Err(StoreError::Conflict("invite use was not consumed".into()));
    }
    let grant = admit_on(
        connection,
        resource,
        identity_id,
        invite.grants_role,
        None,
        (&by, now),
        None,
    )
    .await?;
    if resource.kind == "app" {
        remember_admitted_name_on(connection, &caller_text, redemption.profile, now).await?;
        resolve_knocks_on(
            connection,
            resource,
            &caller_text,
            identity_id,
            &by,
            grant.role,
            now,
        )
        .await?;
        super::notifications::record_on(
            connection,
            resource,
            &caller_text,
            grant.role,
            now,
            redemption.profile,
        )
        .await?;
    }
    Ok(AppInviteAnswer {
        status: AppInviteStatus::Joined,
        role: Some(grant.role),
        expires_at: None,
        bound,
    })
}

/// accept the caller's pending knocks on this app with the redemption. a
/// knock whose decision is already underway is left to that decision.
async fn resolve_knocks_on(
    connection: &mut SqliteConnection,
    resource: &Resource,
    identity: &str,
    identity_id: Uuid,
    by: &str,
    role: Role,
    now: i64,
) -> Result<(), StoreError> {
    let rows =
        crate::knock::sqlite::pending_app_knocks_on(connection, &resource.id, identity).await?;
    for row in rows {
        let Ok(requester) = PeerKey::parse(&row.node_id) else {
            continue;
        };
        match identity_id_on(connection, &requester).await {
            Ok(id) if id == identity_id => {}
            Ok(_) | Err(StoreError::NotFound) => continue,
            Err(error) => return Err(error),
        }
        let decision = KnockDecision {
            by_node_id: by.to_string(),
            outcome: KnockStatus::Accepted,
            granted_role: Some(role.as_str().to_string()),
            at: now,
        };
        match crate::knock::sqlite::record_resource_receipt_on(connection, row.id, &decision).await
        {
            Ok(()) | Err(StoreError::KnockDecisionUnavailable) => {}
            Err(error) => return Err(error),
        }
    }
    Ok(())
}
