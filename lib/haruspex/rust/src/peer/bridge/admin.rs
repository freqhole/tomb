use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    acl::Role,
    identity::PeerKey,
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

impl Input {
    fn allows_remote(&self) -> bool {
        self.resource.kind == AdminResourceKind::App
            && !self.resource.id.is_empty()
            && matches!(
                &self.request,
                Request::ListMembers { .. }
                    | Request::ChangeRole { .. }
                    | Request::Remove { .. }
                    | Request::Restore { .. }
                    | Request::ListRequests { .. }
                    | Request::Expiry
                    | Request::Decide { .. }
                    | Request::DecideAll { .. }
                    | Request::ListInvites { .. }
                    | Request::GenerateInvites { .. }
                    | Request::RevokeInvite { .. }
                    | Request::ChangeInviteRole { .. }
                    | Request::ShareInviteText { .. }
                    | Request::InvitePayload { .. }
            )
    }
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
    #[serde(rename = "request_expiry")]
    Expiry,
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

pub(super) async fn linked_hosted_apps(
    core: &PeerCore,
    input: Value,
) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Input {
        device: PeerKey,
    }
    let Input { device } = params(input)?;
    super::json_value(core.linked_hosted_apps(&device).await?)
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
        .map(|row| (row.id, (row.clone(), None, None)))
        .collect();
    for resource in resources {
        let admin = match core.admin(resource).await {
            Ok(admin) => admin,
            Err(AdminError::NotAdmin) => continue,
            Err(error) => return Err(error),
        };
        match admin.request_rows(true, MAX_KNOCKS).await {
            Ok(projected) => rows.extend(projected.into_iter().map(|(row, trust)| {
                let profile = row.requester_profile();
                (row.id, (row, trust, profile))
            })),
            Err(AdminError::NotAdmin) => continue,
            Err(error) => return Err(error),
        }
    }
    let mut rows: Vec<_> = rows.into_values().collect();
    rows.sort_unstable_by_key(|(row, ..)| (std::cmp::Reverse(row.created_at), row.id));
    Ok(rows
        .into_iter()
        .take(MAX_KNOCKS)
        .map(|(row, trust, profile)| {
            let mut wire = BridgeKnockRecord::from(&row);
            wire.trust = trust;
            wire.profile = profile;
            wire
        })
        .collect())
}

pub(super) async fn call(core: &PeerCore, mut input: Value) -> Result<Value, BridgeError> {
    // only the shell can supply a route; peer ingress decodes the strict Input directly.
    if let Some(authority) = input
        .as_object_mut()
        .and_then(|map| map.remove("authority"))
    {
        let authority = params::<PeerKey>(authority)?;
        let operation =
            Input::deserialize(&input).map_err(|error| BridgeError::new("bad_request", error))?;
        if !operation.allows_remote() {
            return Err(BridgeError::new(
                "bad_request",
                "invalid remote admin operation",
            ));
        }
        let checks_expiry = matches!(operation.request, Request::Expiry);
        return core
            .admin_via(&authority, input)
            .await
            .filter(|value| !checks_expiry || AdminRequestExpiry::deserialize(value).is_ok())
            .ok_or_else(|| BridgeError::new("failed", "remote administration unavailable"));
    }
    let Input { resource, request } = params(input)?;
    dispatch(core.admin(resource).await?, request).await
}

pub(in crate::peer) async fn remote(
    context: &crate::peer::core::Context,
    device: &PeerKey,
    input: Value,
) -> Option<Value> {
    let input: Input = params(input).ok()?;
    if !input.allows_remote() {
        return None;
    }
    let Input { resource, request } = input;
    let admin = context.admin_for(device, resource).await.ok()?;
    dispatch(admin, request).await.ok()
}

async fn dispatch(admin: PeerAdmin<'_>, request: Request) -> Result<Value, BridgeError> {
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
        Request::Expiry => encode(admin.request_expiry().await),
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
