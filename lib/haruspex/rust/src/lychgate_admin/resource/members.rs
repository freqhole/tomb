use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use crate::{account::AccountQuery, acl::Role, api::wire_id, knock::StrongAssertion};

use super::{account_error, check_role, AdminError, PeerAdmin};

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

enum Edit {
    ChangeRole(Role),
    Remove,
    Restore,
}

impl PeerAdmin {
    pub async fn list_members(
        &self,
        options: AdminMemberListOptions,
    ) -> Result<Vec<AdminMember>, AdminError> {
        let (session, caller) = self.authorize().await?;
        if options.limit == Some(0) {
            return Err(AdminError::InvalidOptions);
        }
        let query = AccountQuery {
            include_deleted: options.include_removed,
            limit: Some(options.limit.unwrap_or(50)),
            offset: Some(options.offset.unwrap_or(0)),
            ..Default::default()
        };
        let accounts = session
            .accounts()
            .list_as(caller.identity_id.unwrap(), &query)
            .await
            .map_err(account_error)?;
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
        let (session, caller) = self.authorize().await?;
        let (action, next) = match edit {
            Edit::ChangeRole(role) => {
                check_role(role)?;
                ("change-role", Some(role))
            }
            Edit::Remove => ("remove", None),
            Edit::Restore => ("restore", None),
        };
        let target = Uuid::parse_str(id).map_err(|_| AdminError::NotFound)?;
        let accounts = session.accounts();
        let account = accounts
            .get(target)
            .await
            .map_err(|_| AdminError::Failed)?
            .ok_or(AdminError::NotFound)?;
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
        let actor = caller.identity_id.unwrap();
        if account.role == Role::Admin && active {
            let query = AccountQuery {
                role: Some(Role::Admin),
                limit: Some(2),
                ..Default::default()
            };
            let admins = accounts
                .list_as(actor, &query)
                .await
                .map_err(account_error)?;
            if !admins.iter().any(|other| {
                other.id != target && other.role == Role::Admin && other.deleted_at.is_none()
            }) {
                return Err(AdminError::LastAdmin);
            }
        }
        if account.role == Role::Admin || next == Some(Role::Admin) {
            let operation = [
                json!("member"),
                json!(action),
                json!(wire_id(target)),
                json!(next),
            ];
            self.strong(session.as_ref(), &caller, &operation, proof)
                .await?;
        }
        match edit {
            Edit::ChangeRole(role) => accounts.set_role_as(actor, target, role).await,
            Edit::Remove => accounts.delete_as(actor, target, self.now_seconds()).await,
            Edit::Restore => accounts.restore_as(actor, target).await,
        }
        .map_err(account_error)?;
        Ok(())
    }
}
