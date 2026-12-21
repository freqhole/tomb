use std::collections::HashSet;

use zod_gen::ZodGenerator;

use super::{
    invites::{
        AdminGeneratedInvite, AdminInviteInfo, AdminInvitesGenerateRequest,
        AdminInvitesGenerateResponse, AdminInvitesListRequest, AdminInvitesRevokeAllResponse,
        AdminInvitesRevokeRequest, AdminInvitesUpdateRoleRequest,
    },
    knocks::{
        AcceptKnockRequest, CreateKnockRequest, DeleteKnockRequest, DeviceLinkedCallbackRequest,
        GetKnockRequest, KnockAcceptedCallbackRequest, KnockRequest, KnockStatus,
        KnockStatusResponse, KnocksAcceptRequest, KnocksDeleteRequest, KnocksRejectAllResponse,
        KnocksRejectRequest, ProcessKnockRequest, RejectKnockRequest,
    },
    passkeys::{
        DeletePasskeyRequest, LinkNodeRequest, PasskeyCredentialSummary, RegisterStartRequest,
        StartLoginRequest, UpdatePasskeyNameRequest,
    },
    peers::{
        AdminPeerNodeSummary, AdminPeerSummary, AdminPeersAllowRequest, AdminPeersAllowResponse,
        AdminPeersHardDeleteRequest, AdminPeersHardDeleteResponse, AdminPeersListAllRequest,
        AdminPeersListForUserRequest, AdminPeersReassignUserRequest, AdminPeersRemoveRequest,
        AdminPeersRestoreRequest, AdminUsersAddPeerNodeRequest, AdminUsersRemovePeerNodeRequest,
    },
    profile::{
        ApiKeyRegenerateResponse, ApiKeyStatusResponse, RedeemInviteRequest,
        RevokeOwnInviteRequest, SelfAccountLinkResponse, UpdateUsernameRequest, WhoAmIResponse,
    },
    support::account_view::AccountView,
    support::response::ErrorDetail,
    users::{
        AdminAccountLinkResponse, AdminUserSummary, AdminUsersDeleteRequest,
        AdminUsersGenerateAccountLinkRequest, AdminUsersGetRequest, AdminUsersHardDeleteRequest,
        AdminUsersListRequest, AdminUsersRestoreRequest, AdminUsersUpdateRoleRequest,
    },
};

pub fn register_types(gen: &mut ZodGenerator, registered: &mut HashSet<String>) {
    gen.add_schema::<AccountView>("AccountView");
    registered.insert("AccountView".to_string());
    gen.add_schema::<WhoAmIResponse>("WhoAmIResponse");
    registered.insert("WhoAmIResponse".to_string());
    gen.add_schema::<ErrorDetail>("ErrorDetail");
    registered.insert("ErrorDetail".to_string());
    gen.add_schema::<DeviceLinkedCallbackRequest>("DeviceLinkedCallbackRequest");
    registered.insert("DeviceLinkedCallbackRequest".to_string());
    gen.add_schema::<KnockAcceptedCallbackRequest>("KnockAcceptedCallbackRequest");
    registered.insert("KnockAcceptedCallbackRequest".to_string());
    gen.add_schema::<ApiKeyStatusResponse>("ApiKeyStatusResponse");
    registered.insert("ApiKeyStatusResponse".to_string());
    gen.add_schema::<ApiKeyRegenerateResponse>("ApiKeyRegenerateResponse");
    registered.insert("ApiKeyRegenerateResponse".to_string());
    gen.add_schema::<RedeemInviteRequest>("RedeemInviteRequest");
    registered.insert("RedeemInviteRequest".to_string());
    gen.add_schema::<RegisterStartRequest>("RegisterStartRequest");
    registered.insert("RegisterStartRequest".to_string());
    gen.add_schema::<StartLoginRequest>("StartLoginRequest");
    registered.insert("StartLoginRequest".to_string());
    gen.add_schema::<PasskeyCredentialSummary>("PasskeyCredentialSummary");
    registered.insert("PasskeyCredentialSummary".to_string());
    gen.add_schema::<DeletePasskeyRequest>("DeletePasskeyRequest");
    registered.insert("DeletePasskeyRequest".to_string());
    gen.add_schema::<LinkNodeRequest>("LinkNodeRequest");
    registered.insert("LinkNodeRequest".to_string());
    gen.add_schema::<UpdateUsernameRequest>("UpdateUsernameRequest");
    registered.insert("UpdateUsernameRequest".to_string());
    gen.add_schema::<RevokeOwnInviteRequest>("RevokeOwnInviteRequest");
    registered.insert("RevokeOwnInviteRequest".to_string());
    gen.add_schema::<SelfAccountLinkResponse>("SelfAccountLinkResponse");
    registered.insert("SelfAccountLinkResponse".to_string());
    gen.add_schema::<UpdatePasskeyNameRequest>("UpdatePasskeyNameRequest");
    registered.insert("UpdatePasskeyNameRequest".to_string());
    gen.add_schema::<KnockRequest>("KnockRequest");
    registered.insert("KnockRequest".to_string());
    gen.add_schema::<KnockStatus>("KnockStatus");
    registered.insert("KnockStatus".to_string());
    gen.add_schema::<KnockStatusResponse>("KnockStatusResponse");
    registered.insert("KnockStatusResponse".to_string());
    gen.add_schema::<CreateKnockRequest>("CreateKnockRequest");
    registered.insert("CreateKnockRequest".to_string());
    gen.add_schema::<ProcessKnockRequest>("ProcessKnockRequest");
    registered.insert("ProcessKnockRequest".to_string());
    gen.add_schema::<GetKnockRequest>("GetKnockRequest");
    registered.insert("GetKnockRequest".to_string());
    gen.add_schema::<AcceptKnockRequest>("AcceptKnockRequest");
    registered.insert("AcceptKnockRequest".to_string());
    gen.add_schema::<RejectKnockRequest>("RejectKnockRequest");
    registered.insert("RejectKnockRequest".to_string());
    gen.add_schema::<DeleteKnockRequest>("DeleteKnockRequest");
    registered.insert("DeleteKnockRequest".to_string());
    gen.add_schema::<KnocksAcceptRequest>("KnocksAcceptRequest");
    registered.insert("KnocksAcceptRequest".to_string());
    gen.add_schema::<KnocksRejectRequest>("KnocksRejectRequest");
    registered.insert("KnocksRejectRequest".to_string());
    gen.add_schema::<KnocksDeleteRequest>("KnocksDeleteRequest");
    registered.insert("KnocksDeleteRequest".to_string());
    gen.add_schema::<KnocksRejectAllResponse>("KnocksRejectAllResponse");
    registered.insert("KnocksRejectAllResponse".to_string());
    gen.add_schema::<AdminUserSummary>("AdminUserSummary");
    registered.insert("AdminUserSummary".to_string());
    gen.add_schema::<AdminUsersListRequest>("AdminUsersListRequest");
    registered.insert("AdminUsersListRequest".to_string());
    gen.add_schema::<AdminUsersGetRequest>("AdminUsersGetRequest");
    registered.insert("AdminUsersGetRequest".to_string());
    gen.add_schema::<AdminUsersUpdateRoleRequest>("AdminUsersUpdateRoleRequest");
    registered.insert("AdminUsersUpdateRoleRequest".to_string());
    gen.add_schema::<AdminUsersDeleteRequest>("AdminUsersDeleteRequest");
    registered.insert("AdminUsersDeleteRequest".to_string());
    gen.add_schema::<AdminUsersHardDeleteRequest>("AdminUsersHardDeleteRequest");
    registered.insert("AdminUsersHardDeleteRequest".to_string());
    gen.add_schema::<AdminUsersRestoreRequest>("AdminUsersRestoreRequest");
    registered.insert("AdminUsersRestoreRequest".to_string());
    gen.add_schema::<AdminUsersGenerateAccountLinkRequest>("AdminUsersGenerateAccountLinkRequest");
    registered.insert("AdminUsersGenerateAccountLinkRequest".to_string());
    gen.add_schema::<AdminAccountLinkResponse>("AdminAccountLinkResponse");
    registered.insert("AdminAccountLinkResponse".to_string());
    gen.add_schema::<AdminUsersAddPeerNodeRequest>("AdminUsersAddPeerNodeRequest");
    registered.insert("AdminUsersAddPeerNodeRequest".to_string());
    gen.add_schema::<AdminUsersRemovePeerNodeRequest>("AdminUsersRemovePeerNodeRequest");
    registered.insert("AdminUsersRemovePeerNodeRequest".to_string());
    gen.add_schema::<AdminInviteInfo>("AdminInviteInfo");
    registered.insert("AdminInviteInfo".to_string());
    gen.add_schema::<AdminInvitesListRequest>("AdminInvitesListRequest");
    registered.insert("AdminInvitesListRequest".to_string());
    gen.add_schema::<AdminInvitesGenerateRequest>("AdminInvitesGenerateRequest");
    registered.insert("AdminInvitesGenerateRequest".to_string());
    gen.add_schema::<AdminGeneratedInvite>("AdminGeneratedInvite");
    registered.insert("AdminGeneratedInvite".to_string());
    gen.add_schema::<AdminInvitesGenerateResponse>("AdminInvitesGenerateResponse");
    registered.insert("AdminInvitesGenerateResponse".to_string());
    gen.add_schema::<AdminInvitesRevokeRequest>("AdminInvitesRevokeRequest");
    registered.insert("AdminInvitesRevokeRequest".to_string());
    gen.add_schema::<AdminInvitesRevokeAllResponse>("AdminInvitesRevokeAllResponse");
    registered.insert("AdminInvitesRevokeAllResponse".to_string());
    gen.add_schema::<AdminInvitesUpdateRoleRequest>("AdminInvitesUpdateRoleRequest");
    registered.insert("AdminInvitesUpdateRoleRequest".to_string());
    gen.add_schema::<AdminPeerSummary>("AdminPeerSummary");
    registered.insert("AdminPeerSummary".to_string());
    gen.add_schema::<AdminPeerNodeSummary>("AdminPeerNodeSummary");
    registered.insert("AdminPeerNodeSummary".to_string());
    gen.add_schema::<AdminPeersListForUserRequest>("AdminPeersListForUserRequest");
    registered.insert("AdminPeersListForUserRequest".to_string());
    gen.add_schema::<AdminPeersListAllRequest>("AdminPeersListAllRequest");
    registered.insert("AdminPeersListAllRequest".to_string());
    gen.add_schema::<AdminPeersRemoveRequest>("AdminPeersRemoveRequest");
    registered.insert("AdminPeersRemoveRequest".to_string());
    gen.add_schema::<AdminPeersRestoreRequest>("AdminPeersRestoreRequest");
    registered.insert("AdminPeersRestoreRequest".to_string());
    gen.add_schema::<AdminPeersAllowRequest>("AdminPeersAllowRequest");
    registered.insert("AdminPeersAllowRequest".to_string());
    gen.add_schema::<AdminPeersAllowResponse>("AdminPeersAllowResponse");
    registered.insert("AdminPeersAllowResponse".to_string());
    gen.add_schema::<AdminPeersHardDeleteRequest>("AdminPeersHardDeleteRequest");
    registered.insert("AdminPeersHardDeleteRequest".to_string());
    gen.add_schema::<AdminPeersHardDeleteResponse>("AdminPeersHardDeleteResponse");
    registered.insert("AdminPeersHardDeleteResponse".to_string());
    gen.add_schema::<AdminPeersReassignUserRequest>("AdminPeersReassignUserRequest");
    registered.insert("AdminPeersReassignUserRequest".to_string());
}
