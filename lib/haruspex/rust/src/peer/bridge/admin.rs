use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    acl::Role,
    knock::{KnockRecord, StrongAssertion},
    peer::{admin::*, PeerCore},
};

use super::{params, wire::BridgeKnockRecord, BridgeError};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    resource: AdminResource,
    request: Request,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Request {
    Open,
    ListMembers {
        #[serde(default)]
        options: AdminMemberListOptions,
    },
    ChangeRole {
        id: String,
        role: Role,
        proof: Option<StrongAssertion>,
    },
    Remove {
        id: String,
        proof: Option<StrongAssertion>,
    },
    Restore {
        id: String,
        proof: Option<StrongAssertion>,
    },
    ListRequests {
        #[serde(default)]
        include_resolved: bool,
    },
    Decide {
        id: String,
        decision: AdminRequestDecision,
        proof: Option<StrongAssertion>,
    },
    DecideAll {
        filter: AdminRequestFilter,
        decision: AdminRequestDecision,
    },
    ListInvites {
        #[serde(default)]
        active_only: bool,
    },
    GenerateInvites {
        options: AdminInviteOptions,
        proof: Option<StrongAssertion>,
    },
    RevokeInvite {
        code: String,
        proof: Option<StrongAssertion>,
    },
    ChangeInviteRole {
        code: String,
        role: Role,
        proof: Option<StrongAssertion>,
    },
    ShareInviteText {
        code: String,
    },
    InvitePayload {
        code: String,
    },
}

impl From<AdminError> for BridgeError {
    fn from(error: AdminError) -> Self {
        Self::new(error.code(), error)
    }
}

fn encode(result: Result<impl Serialize, AdminError>) -> Result<Value, BridgeError> {
    serde_json::to_value(result?).map_err(|error| BridgeError::new("failed", error))
}

pub(super) async fn list(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Empty {}
    let Empty {} = params(input)?;
    encode(core.administered_resources().await)
}

pub(super) async fn snapshot_knocks(
    core: &PeerCore,
    inbound: &[KnockRecord],
) -> Result<Vec<BridgeKnockRecord>, AdminError> {
    const MAX_KNOCKS: usize = 256;
    let resources = core.administered_resources().await?;
    if resources.is_empty() {
        return Ok(inbound.iter().map(Into::into).collect());
    }
    let mut rows: std::collections::HashMap<_, _> = inbound
        .iter()
        .map(|row| (row.id, (row.clone(), None)))
        .collect();
    for resource in resources {
        let admin = match core.admin(resource).await {
            Ok(admin) => admin,
            Err(AdminError::NotAdmin) => continue,
            Err(error) => return Err(error),
        };
        match admin.request_rows(true, MAX_KNOCKS).await {
            Ok(projected) => rows.extend(projected.into_iter().map(|pair| (pair.0.id, pair))),
            Err(AdminError::NotAdmin) => continue,
            Err(error) => return Err(error),
        }
    }
    let mut rows: Vec<_> = rows.into_values().collect();
    rows.sort_unstable_by_key(|(row, _)| (std::cmp::Reverse(row.created_at), row.id));
    Ok(rows
        .into_iter()
        .take(MAX_KNOCKS)
        .map(|(row, trust)| {
            let mut wire = BridgeKnockRecord::from(&row);
            wire.trust = trust;
            wire
        })
        .collect())
}

pub(super) async fn call(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    let Input { resource, request } = params(input)?;
    let admin = core.admin(resource).await?;
    match request {
        Request::Open => Ok(Value::Null),
        Request::ListMembers { options } => encode(admin.list_members(options).await),
        Request::ChangeRole { id, role, proof } => {
            encode(admin.change_member_role(&id, role, proof.as_ref()).await)
        }
        Request::Remove { id, proof } => encode(admin.remove_member(&id, proof.as_ref()).await),
        Request::Restore { id, proof } => encode(admin.restore_member(&id, proof.as_ref()).await),
        Request::ListRequests { include_resolved } => {
            encode(admin.list_requests(include_resolved).await)
        }
        Request::Decide {
            id,
            decision,
            proof,
        } => encode(admin.decide_request(&id, decision, proof.as_ref()).await),
        Request::DecideAll { filter, decision } => {
            encode(admin.decide_requests(filter, decision).await)
        }
        Request::ListInvites { active_only } => encode(admin.list_invites(active_only).await),
        Request::GenerateInvites { options, proof } => {
            encode(admin.generate_invites(options, proof.as_ref()).await)
        }
        Request::RevokeInvite { code, proof } => {
            encode(admin.revoke_invite(&code, proof.as_ref()).await)
        }
        Request::ChangeInviteRole { code, role, proof } => {
            encode(admin.change_invite_role(&code, role, proof.as_ref()).await)
        }
        Request::ShareInviteText { code } => encode(admin.share_invite_text(&code).await),
        Request::InvitePayload { code } => encode(admin.invite_payload(&code).await),
    }
}
