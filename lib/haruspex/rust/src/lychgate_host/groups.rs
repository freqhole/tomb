use axum::{
    extract::{Path, State},
    Json,
};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tower_sessions::Session;
use uuid::Uuid;

use crate::group::{store::ManagedGroupMember, Group};

use super::{accounts::actor, now, success, ApiResult, Host};

#[derive(Deserialize)]
pub(super) struct CreateGroup {
    name: String,
}

#[derive(Serialize)]
pub(super) struct GroupSummary {
    #[serde(flatten)]
    group: Group,
    is_admin: bool,
}

pub(super) async fn groups(
    State(host): State<Arc<Host>>,
    session: Session,
) -> ApiResult<Vec<GroupSummary>> {
    let actor = actor(&host, &session).await?;
    let mut result = Vec::new();
    for id in host.stores.groups.groups_for(actor.id).await? {
        if let Some(group) = host.stores.groups.get_group(id).await? {
            let is_admin = host.stores.groups.admins_of(id).await?.contains(&actor.id);
            result.push(GroupSummary { group, is_admin });
        }
    }
    Ok(success(result))
}

pub(super) async fn create_group(
    State(host): State<Arc<Host>>,
    session: Session,
    Json(req): Json<CreateGroup>,
) -> ApiResult<Group> {
    let actor = actor(&host, &session).await?;
    let group = host
        .stores
        .groups
        .create_group_as(
            actor.id,
            Group {
                id: Uuid::new_v4(),
                name: req.name,
                color: None,
                created_at: now(),
                resource: None,
                scopes: Vec::new(),
            },
        )
        .await?;
    Ok(success(group))
}

pub(super) async fn members(
    State(host): State<Arc<Host>>,
    session: Session,
    Path(group): Path<Uuid>,
) -> ApiResult<Vec<ManagedGroupMember>> {
    let actor = actor(&host, &session).await?;
    Ok(success(
        host.stores.groups.members_as(actor.id, group).await?,
    ))
}

#[derive(Deserialize)]
pub(super) struct ChangeMember {
    identity_id: Uuid,
    action: MemberAction,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum MemberAction {
    Add,
    Remove,
    Promote,
    Demote,
}

pub(super) async fn change_member(
    State(host): State<Arc<Host>>,
    session: Session,
    Path(group): Path<Uuid>,
    Json(req): Json<ChangeMember>,
) -> ApiResult<()> {
    let actor = actor(&host, &session).await?;
    let groups = &host.stores.groups;
    match req.action {
        MemberAction::Add => {
            groups
                .add_member_as(actor.id, group, req.identity_id, now())
                .await?;
        }
        MemberAction::Remove => {
            groups
                .remove_member_as(actor.id, group, req.identity_id)
                .await?
        }
        MemberAction::Promote | MemberAction::Demote => {
            groups
                .set_admin_as(
                    actor.id,
                    group,
                    req.identity_id,
                    matches!(req.action, MemberAction::Promote),
                )
                .await?
        }
    }
    Ok(success(()))
}
