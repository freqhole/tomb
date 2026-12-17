/// authorization required to invoke an admin command.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AdminAuth {
    /// caller must have at least the admin role
    Admin,
}

impl AdminAuth {
    pub fn as_str(&self) -> &'static str {
        match self {
            AdminAuth::Admin => "admin",
        }
    }
}

/// metadata describing a single admin command.
#[derive(Debug, Clone, Copy)]
pub struct AdminCommandInfo {
    /// command identifier matched in `admin_dispatch::handle()`
    pub name: &'static str,
    /// rust request type (or `"EmptyRequest"` / `"()"` if no payload)
    pub request_type: &'static str,
    /// rust response type (`"Vec<X>"` for arrays, `"serde_json::Value"` for untyped passthrough)
    pub response_type: &'static str,
    /// what role may invoke the command
    pub auth: AdminAuth,
}

/// admin commands implemented by haruspex.
pub fn admin_commands() -> &'static [AdminCommandInfo] {
    const COMMANDS: &[AdminCommandInfo] = &[
        AdminCommandInfo {
            name: "knocks_list",
            request_type: "EmptyRequest",
            response_type: "Vec<KnockRequest>",
            auth: AdminAuth::Admin,
        },
        AdminCommandInfo {
            name: "knocks_list_all",
            request_type: "EmptyRequest",
            response_type: "Vec<KnockRequest>",
            auth: AdminAuth::Admin,
        },
        AdminCommandInfo {
            name: "knocks_accept",
            request_type: "KnocksAcceptRequest",
            response_type: "KnockRequest",
            auth: AdminAuth::Admin,
        },
        AdminCommandInfo {
            name: "knocks_reject",
            request_type: "KnocksRejectRequest",
            response_type: "KnockRequest",
            auth: AdminAuth::Admin,
        },
        AdminCommandInfo {
            name: "knocks_delete",
            request_type: "KnocksDeleteRequest",
            response_type: "EmptyResponse",
            auth: AdminAuth::Admin,
        },
        AdminCommandInfo {
            name: "knocks_reject_all",
            request_type: "EmptyRequest",
            response_type: "KnocksRejectAllResponse",
            auth: AdminAuth::Admin,
        },
        AdminCommandInfo {
            name: "users_list",
            request_type: "AdminUsersListRequest",
            response_type: "Vec<AdminUserSummary>",
            auth: AdminAuth::Admin,
        },
        AdminCommandInfo {
            name: "users_get",
            request_type: "AdminUsersGetRequest",
            response_type: "AdminUserSummary",
            auth: AdminAuth::Admin,
        },
        AdminCommandInfo {
            name: "users_add_peer_node",
            request_type: "AdminUsersAddPeerNodeRequest",
            response_type: "AdminPeerNodeSummary",
            auth: AdminAuth::Admin,
        },
        AdminCommandInfo {
            name: "users_remove_peer_node",
            request_type: "AdminUsersRemovePeerNodeRequest",
            response_type: "EmptyResponse",
            auth: AdminAuth::Admin,
        },
        AdminCommandInfo {
            name: "users_update_role",
            request_type: "AdminUsersUpdateRoleRequest",
            response_type: "EmptyResponse",
            auth: AdminAuth::Admin,
        },
        AdminCommandInfo {
            name: "users_delete",
            request_type: "AdminUsersDeleteRequest",
            response_type: "EmptyResponse",
            auth: AdminAuth::Admin,
        },
        AdminCommandInfo {
            name: "users_hard_delete",
            request_type: "AdminUsersHardDeleteRequest",
            response_type: "EmptyResponse",
            auth: AdminAuth::Admin,
        },
        AdminCommandInfo {
            name: "users_restore",
            request_type: "AdminUsersRestoreRequest",
            response_type: "AdminUserSummary",
            auth: AdminAuth::Admin,
        },
        AdminCommandInfo {
            name: "users_generate_account_link",
            request_type: "AdminUsersGenerateAccountLinkRequest",
            response_type: "AdminAccountLinkResponse",
            auth: AdminAuth::Admin,
        },
        AdminCommandInfo {
            name: "invites_list",
            request_type: "AdminInvitesListRequest",
            response_type: "Vec<AdminInviteInfo>",
            auth: AdminAuth::Admin,
        },
        AdminCommandInfo {
            name: "invites_generate",
            request_type: "AdminInvitesGenerateRequest",
            response_type: "AdminInvitesGenerateResponse",
            auth: AdminAuth::Admin,
        },
        AdminCommandInfo {
            name: "invites_revoke",
            request_type: "AdminInvitesRevokeRequest",
            response_type: "EmptyResponse",
            auth: AdminAuth::Admin,
        },
        AdminCommandInfo {
            name: "invites_revoke_all",
            request_type: "EmptyRequest",
            response_type: "AdminInvitesRevokeAllResponse",
            auth: AdminAuth::Admin,
        },
        AdminCommandInfo {
            name: "invites_update_role",
            request_type: "AdminInvitesUpdateRoleRequest",
            response_type: "EmptyResponse",
            auth: AdminAuth::Admin,
        },
        AdminCommandInfo {
            name: "peers_list_all",
            request_type: "AdminPeersListAllRequest",
            response_type: "Vec<AdminPeerSummary>",
            auth: AdminAuth::Admin,
        },
        AdminCommandInfo {
            name: "peers_list_for_user",
            request_type: "AdminPeersListForUserRequest",
            response_type: "Vec<AdminPeerNodeSummary>",
            auth: AdminAuth::Admin,
        },
        AdminCommandInfo {
            name: "peers_remove",
            request_type: "AdminPeersRemoveRequest",
            response_type: "EmptyResponse",
            auth: AdminAuth::Admin,
        },
        AdminCommandInfo {
            name: "peers_restore",
            request_type: "AdminPeersRestoreRequest",
            response_type: "EmptyResponse",
            auth: AdminAuth::Admin,
        },
        AdminCommandInfo {
            name: "peers_hard_delete",
            request_type: "AdminPeersHardDeleteRequest",
            response_type: "AdminPeersHardDeleteResponse",
            auth: AdminAuth::Admin,
        },
        AdminCommandInfo {
            name: "peers_reassign_user",
            request_type: "AdminPeersReassignUserRequest",
            response_type: "EmptyResponse",
            auth: AdminAuth::Admin,
        },
        AdminCommandInfo {
            name: "peers_allow",
            request_type: "AdminPeersAllowRequest",
            response_type: "AdminPeersAllowResponse",
            auth: AdminAuth::Admin,
        },
    ];
    COMMANDS
}
