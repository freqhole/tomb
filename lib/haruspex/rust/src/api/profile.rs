//! the signed-in account's own api: who am i, api key, username, account-link
//! codes, and redeeming an invite code.
//!
//! wire types and handlers over the managed stores. every method acts on the
//! caller's own account; admin commands live in [`super::users`].

use super::support::caller::{wire_id, Caller};
use super::support::helpers::{decode, to_value, JsonResponse};
use super::support::response::{ApiResponse, Respond};
use crate::account::{AccountManagementError, ManagedAccountStore};
use crate::auth::{ApiKeyError, ManagedApiKeyStore};
use crate::invite::store::{
    InviteManagementError, InviteManagementStore, ManagedInviteStore, RedeemedInvite,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use time::OffsetDateTime;
use uuid::Uuid;
use zod_gen_derive::ZodSchema;

const SELF_LINK_WORDS: usize = 4;
const KEY_SAVED_WARNING: &str =
    "API key regenerated successfully. Save this key securely - it won't be shown again.";

/// whoami response: the current authenticated account
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct WhoAmIResponse {
    pub user_id: String,
    pub username: String,
    pub role: String,
}

/// api key status response: whether the account has an api key
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct ApiKeyStatusResponse {
    pub has_api_key: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_key_preview: Option<String>,
}

/// api key regenerate response: the new api key, shown once
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct ApiKeyRegenerateResponse {
    pub api_key: String,
    pub message: String,
}

/// redeem invite code request
///
/// for regular invite codes: username is required to create a new account
/// for account-link codes: username is ignored (the linked account is used)
/// for P2P connections: node_id links the peer to the account for future auth
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct RedeemInviteRequest {
    pub invite_code: String,
    /// required for regular invite codes, ignored for account-link codes
    pub username: Option<String>,
    /// set by the P2P transport from the authenticated connection; HTTP rejects it
    pub node_id: Option<String>,
}

/// request to update the current account's own username
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct UpdateUsernameRequest {
    pub username: String,
}

/// request to revoke one of the caller's own account-link invite codes
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct RevokeOwnInviteRequest {
    pub code: String,
}

/// response for self-serve account-link code generation
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct SelfAccountLinkResponse {
    pub code: String,
    pub expires_at: i64,
}

/// the account a redeemed code signed in or created
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct RedeemedUser {
    pub id: String,
    pub username: String,
    pub role: String,
}

/// response for redeeming an invite code
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct RedeemInviteResponse {
    pub message: String,
    pub user: RedeemedUser,
}

/// the app's side of the profile api.
pub struct ProfileApi<'a, A, K, I> {
    pub accounts: &'a A,
    pub keys: &'a K,
    pub invites: &'a I,
    /// `(word_count, count)` to that many codes
    pub new_codes: &'a (dyn Fn(usize, u32) -> ApiResponse<Vec<String>> + Sync),
}

fn now() -> i64 {
    OffsetDateTime::now_utc().unix_timestamp()
}

fn account_of(caller: &Caller) -> Result<Uuid, AccountManagementError> {
    caller.account_id().ok_or(AccountManagementError::NotFound)
}

impl<A, K, I> ProfileApi<'_, A, K, I>
where
    A: ManagedAccountStore,
    K: ManagedApiKeyStore,
    I: ManagedInviteStore + InviteManagementStore,
{
    pub async fn whoami(&self, caller: &Caller) -> ApiResponse<WhoAmIResponse> {
        let found = match account_of(caller) {
            Ok(id) => self
                .accounts
                .get(id)
                .await
                .map_err(AccountManagementError::from)
                .and_then(|account| account.ok_or(AccountManagementError::NotFound)),
            Err(error) => Err(error),
        };
        found
            .map(|account| WhoAmIResponse {
                user_id: wire_id(account.id),
                username: account.username,
                role: account.role.to_string(),
            })
            .respond("User found")
    }

    pub async fn api_key_status(&self, caller: &Caller) -> ApiResponse<ApiKeyStatusResponse> {
        let status = match caller.account_id() {
            Some(id) => self.keys.has_key(id).await,
            None => Err(ApiKeyError::AccountNotFound),
        };
        status
            .map(|has_api_key| ApiKeyStatusResponse {
                has_api_key,
                api_key_preview: None,
            })
            .respond("api key status retrieved")
    }

    /// issue a new key for the caller, replacing any existing one.
    pub async fn regenerate_api_key(
        &self,
        caller: &Caller,
    ) -> ApiResponse<ApiKeyRegenerateResponse> {
        let issued = match caller.account_id() {
            Some(id) => self.keys.issue_key(id).await,
            None => Err(ApiKeyError::AccountNotFound),
        };
        issued
            .map(|(_, api_key)| ApiKeyRegenerateResponse {
                api_key,
                message: KEY_SAVED_WARNING.to_string(),
            })
            .respond(KEY_SAVED_WARNING)
    }

    pub async fn update_username(
        &self,
        caller: &Caller,
        request: UpdateUsernameRequest,
    ) -> ApiResponse<WhoAmIResponse> {
        let renamed = match account_of(caller) {
            Ok(id) => self.accounts.rename_self(id, &request.username).await,
            Err(error) => Err(error),
        };
        renamed
            .map(|account| WhoAmIResponse {
                user_id: wire_id(account.id),
                username: account.username,
                role: account.role.to_string(),
            })
            .respond("username updated")
    }

    /// a one-hour account-link code for the caller's own account, so a new
    /// passkey or device can join it.
    pub async fn generate_self_link(
        &self,
        caller: &Caller,
    ) -> ApiResponse<SelfAccountLinkResponse> {
        let code = match (self.new_codes)(SELF_LINK_WORDS, 1) {
            ApiResponse {
                data: Some(mut codes),
                ..
            } if !codes.is_empty() => codes.remove(0),
            failed => return ApiResponse::failure("failed to generate code", failed.errors),
        };
        let created = match caller.account_id() {
            Some(id) => self.invites.create_self_link(id, &code, now()).await,
            None => Err(InviteManagementError::NotAuthorized),
        };
        created
            .map(|invite| SelfAccountLinkResponse {
                code,
                expires_at: invite.link_expires_at.unwrap_or(0),
            })
            .respond("account-link code generated")
    }

    /// the caller's own active account-link codes.
    pub async fn list_own_invites(
        &self,
        caller: &Caller,
    ) -> ApiResponse<Vec<SelfAccountLinkResponse>> {
        let listed = match caller.account_id() {
            Some(id) => self
                .invites
                .list_account_links(id)
                .await
                .map_err(InviteManagementError::from),
            None => Err(InviteManagementError::AccountNotFound),
        };
        listed
            .map(|codes| {
                codes
                    .into_iter()
                    .map(|invite| SelfAccountLinkResponse {
                        code: invite.code,
                        expires_at: invite.link_expires_at.unwrap_or(0),
                    })
                    .collect()
            })
            .respond("own invite codes retrieved")
    }

    pub async fn revoke_own_invite(
        &self,
        caller: &Caller,
        request: RevokeOwnInviteRequest,
    ) -> ApiResponse<()> {
        let revoked = match caller.account_id() {
            Some(id) => self
                .invites
                .deactivate_for_identity(&request.code, id)
                .await
                .map_err(InviteManagementError::from)
                .and_then(|done| {
                    done.then_some(())
                        .ok_or(InviteManagementError::InviteNotFound)
                }),
            None => Err(InviteManagementError::AccountNotFound),
        };
        revoked.respond("invite code revoked")
    }

    /// redeem a public invite code: an account-link code signs in the account
    /// it links; any other creates an account named `username`.
    pub async fn redeem_invite(
        &self,
        request: RedeemInviteRequest,
    ) -> ApiResponse<RedeemInviteResponse> {
        self.invites
            .redeem_code(
                &request.invite_code,
                request.username.as_deref(),
                request.node_id.as_deref(),
                now(),
            )
            .await
            .map(|redeemed: RedeemedInvite| {
                let message = if redeemed.account_link {
                    "logged in via account-link code"
                } else {
                    "user created and logged in"
                };
                RedeemInviteResponse {
                    message: message.to_string(),
                    user: RedeemedUser {
                        id: wire_id(redeemed.account.id),
                        username: redeemed.account.username,
                        role: redeemed.account.role.to_string(),
                    },
                }
            })
            .respond_with(|redeemed| redeemed.message.clone())
    }

    pub async fn whoami_json(&self, caller: &Caller) -> JsonResponse {
        to_value(self.whoami(caller).await)
    }

    pub async fn api_key_status_json(&self, caller: &Caller) -> JsonResponse {
        to_value(self.api_key_status(caller).await)
    }

    pub async fn regenerate_api_key_json(&self, caller: &Caller) -> JsonResponse {
        to_value(self.regenerate_api_key(caller).await)
    }

    pub async fn update_username_json(&self, caller: &Caller, body: Value) -> JsonResponse {
        match decode(body) {
            Ok(request) => to_value(self.update_username(caller, request).await),
            Err(refused) => refused,
        }
    }

    pub async fn generate_self_link_json(&self, caller: &Caller) -> JsonResponse {
        to_value(self.generate_self_link(caller).await)
    }

    pub async fn list_own_invites_json(&self, caller: &Caller) -> JsonResponse {
        to_value(self.list_own_invites(caller).await)
    }

    pub async fn revoke_own_invite_json(&self, caller: &Caller, body: Value) -> JsonResponse {
        match decode(body) {
            Ok(request) => to_value(self.revoke_own_invite(caller, request).await),
            Err(refused) => refused,
        }
    }

    pub async fn redeem_invite_json(&self, body: Value) -> JsonResponse {
        match decode(body) {
            Ok(request) => to_value(self.redeem_invite(request).await),
            Err(refused) => refused,
        }
    }
}
