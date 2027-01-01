use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use crate::{account::AccountQuery, acl::Role, api::wire_id, knock::StrongAssertion};

use super::{AdminError, AdminResourceKind, PeerAdmin};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AdminMemberStatus {
    Active,
    Removed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AdminMember {
    pub id: String,
    pub name: String,
    pub role: Role,
    pub status: AdminMemberStatus,
}

#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AdminMemberListOptions {
    #[serde(default)]
    pub include_removed: bool,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
}

#[derive(Clone, Copy)]
pub enum AdminMemberEdit {
    ChangeRole(Role),
    Remove,
    Restore,
}
use AdminMemberEdit as Edit;

impl PeerAdmin<'_> {
    pub async fn list_members(
        &self,
        options: AdminMemberListOptions,
    ) -> Result<Vec<AdminMember>, AdminError> {
        let (session, _, _directory) = self.authorize().await?;
        if options.limit == Some(0) {
            return Err(AdminError::InvalidOptions);
        }
        let query = AccountQuery {
            include_deleted: options.include_removed,
            limit: Some(options.limit.unwrap_or(50)),
            offset: Some(options.offset.unwrap_or(0)),
            ..Default::default()
        };
        let accounts = session.members(&query).await?;
        Ok(accounts
            .into_iter()
            .map(|account| AdminMember {
                id: wire_id(account.id),
                name: account.username,
                role: account.role,
                status: if account.deleted_at.is_some() {
                    AdminMemberStatus::Removed
                } else {
                    AdminMemberStatus::Active
                },
            })
            .collect())
    }

    pub async fn change_member_role(
        &self,
        id: &str,
        role: Role,
        proof: Option<&StrongAssertion>,
    ) -> Result<(), AdminError> {
        self.edit_member(id, Edit::ChangeRole(role), proof).await
    }

    pub async fn remove_member(
        &self,
        id: &str,
        proof: Option<&StrongAssertion>,
    ) -> Result<(), AdminError> {
        self.edit_member(id, Edit::Remove, proof).await
    }

    pub async fn restore_member(
        &self,
        id: &str,
        proof: Option<&StrongAssertion>,
    ) -> Result<(), AdminError> {
        self.edit_member(id, Edit::Restore, proof).await
    }

    async fn edit_member(
        &self,
        id: &str,
        edit: Edit,
        proof: Option<&StrongAssertion>,
    ) -> Result<(), AdminError> {
        let (session, caller, _directory) = self.authorize().await?;
        let (action, next) = match edit {
            Edit::ChangeRole(role) => {
                if role == Role::Root {
                    return Err(AdminError::InvalidRole);
                }
                ("change-role", Some(role))
            }
            Edit::Remove => ("remove", None),
            Edit::Restore => ("restore", None),
        };
        let target = Uuid::parse_str(id).map_err(|_| AdminError::NotFound)?;
        let account = session.member(target).await?.ok_or(AdminError::NotFound)?;
        if account.role == Role::Root {
            return Err(AdminError::RootProtected);
        }
        let active = account.deleted_at.is_none();
        match edit {
            Edit::ChangeRole(_) if !active => return Err(AdminError::NotFound),
            Edit::ChangeRole(role) if role == account.role => return Ok(()),
            Edit::Remove if !active => return Ok(()),
            Edit::Restore if active => return Ok(()),
            _ => {}
        }
        if account.role == Role::Admin && active {
            let query = AccountQuery {
                role: Some(Role::Admin),
                limit: Some(2),
                ..Default::default()
            };
            let admins = session.members(&query).await?;
            if !admins.iter().any(|other| {
                other.id != target && other.role == Role::Admin && other.deleted_at.is_none()
            }) {
                return Err(AdminError::LastAdmin);
            }
        }
        let local_app_edit = self.resource.kind == AdminResourceKind::App
            && account.role != Role::Blocked
            && matches!(edit, Edit::ChangeRole(_) | Edit::Remove);
        if !local_app_edit && (account.role == Role::Admin || next == Some(Role::Admin)) {
            let operation = [
                json!("member"),
                json!(action),
                json!(wire_id(target)),
                json!(next),
            ];
            self.strong(session.as_ref(), &caller, &operation, proof)
                .await?;
        }
        session
            .edit_member(&account, edit, self.now_seconds())
            .await
    }
}
