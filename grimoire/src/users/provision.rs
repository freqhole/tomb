use crate::response::{GrimoireResponse, Respond};
use crate::users::accounts::{account_store_for, identity_id_for_user, user_from_account};
use crate::users::models::*;
use crate::wordlist::generate_codes;
use haruspex::account::sqlite::SqliteAccountStore;
use haruspex::account::{AccountManagementError, ManagedAccountStore};
use haruspex::error::StoreError;
use haruspex::invite::code::CodeStyle;
use haruspex::invite::sqlite::SqliteInviteStore;
use haruspex::invite::{InviteManagementError, ManagedInviteStore, NewInvite};
use time::OffsetDateTime;
use uuid::Uuid;

/// the account a public invite code produced or linked.
pub struct RedeemedInvite {
    pub user: User,
    /// `true` when the code linked a device to an existing account.
    pub account_link: bool,
}

async fn managed_accounts() -> Result<SqliteAccountStore, AccountManagementError> {
    crate::database::connect_haruspex()
        .await
        .map(account_store_for)
        .map_err(|error| {
            AccountManagementError::Store(StoreError::Conflict(format!(
                "failed to open the account store: {error}"
            )))
        })
}

fn actor_id(user_id: &str) -> Result<Uuid, AccountManagementError> {
    identity_id_for_user(user_id).ok_or(AccountManagementError::NotAuthorized)
}

async fn managed_invites() -> Result<SqliteInviteStore, InviteManagementError> {
    let pool = crate::database::connect_haruspex().await.map_err(|error| {
        InviteManagementError::Store(StoreError::Conflict(format!(
            "failed to open the invite store: {error}"
        )))
    })?;
    Ok(SqliteInviteStore::new(pool))
}

fn invite_actor_id(user_id: &str) -> Result<Uuid, InviteManagementError> {
    identity_id_for_user(user_id).ok_or(InviteManagementError::NotAuthorized)
}

fn invite_target_id(user_id: &str) -> Result<Uuid, InviteManagementError> {
    identity_id_for_user(user_id).ok_or(InviteManagementError::AccountNotFound)
}

async fn create_account(username: &str, role: UserRole) -> Result<User, AccountManagementError> {
    let now = OffsetDateTime::now_utc().unix_timestamp();
    let account = managed_accounts()
        .await?
        .create_account(username, role, now)
        .await?;
    Ok(user_from_account(account))
}

async fn bootstrap_root(username: &str) -> Result<User, AccountManagementError> {
    let now = OffsetDateTime::now_utc().unix_timestamp();
    let account = managed_accounts()
        .await?
        .bootstrap_root(username, now)
        .await?;
    Ok(user_from_account(account))
}

async fn rename_self(actor: &str, username: &str) -> Result<User, AccountManagementError> {
    let account = managed_accounts()
        .await?
        .rename_self(actor_id(actor)?, username)
        .await?;
    Ok(user_from_account(account))
}

async fn create_invites_as(
    actor: &str,
    request: &CreateInviteCodeRequest,
    codes: &[String],
) -> Result<Vec<InviteCode>, InviteManagementError> {
    let now = OffsetDateTime::now_utc().unix_timestamp();
    let link_for_user_id = request
        .link_for_user_id
        .as_deref()
        .map(invite_target_id)
        .transpose()?;
    let invite = NewInvite {
        code_type: Default::default(),
        grants_role: request.grants_role.unwrap_or_else(super::default_role),
        link_for_user_id,
        expires_hours: request.expires_hours.map(i64::from),
        max_uses: request.max_uses.unwrap_or(1),
    };
    let created = managed_invites()
        .await?
        .create_as(invite_actor_id(actor)?, &invite, codes, now)
        .await?;
    Ok(created)
}

async fn create_self_link(actor: &str, code: &str) -> Result<InviteCode, InviteManagementError> {
    let now = OffsetDateTime::now_utc().unix_timestamp();
    let created = managed_invites()
        .await?
        .create_self_link(invite_actor_id(actor)?, code, now)
        .await?;
    Ok(created)
}

async fn create_pairing_code(
    grants_role: UserRole,
    max_uses: i64,
    code: &str,
) -> Result<InviteCode, InviteManagementError> {
    let now = OffsetDateTime::now_utc().unix_timestamp();
    let created = managed_invites()
        .await?
        .create_pairing_code(grants_role, max_uses, code, now)
        .await?;
    Ok(created)
}

async fn check_invite(code: &str) -> Result<InviteCode, InviteManagementError> {
    let now = OffsetDateTime::now_utc().unix_timestamp();
    managed_invites().await?.check_code(code, now).await
}

async fn redeem_code(
    code: &str,
    username: Option<&str>,
    node_id: Option<&str>,
) -> Result<(User, bool), InviteManagementError> {
    let now = OffsetDateTime::now_utc().unix_timestamp();
    let redeemed = managed_invites()
        .await?
        .redeem_code(code, username, node_id, now)
        .await?;
    Ok((user_from_account(redeemed.account), redeemed.account_link))
}

/// bootstrap the initial root user during setup.
pub async fn bootstrap_root_user(username: &str) -> GrimoireResponse<User> {
    bootstrap_root(username).await.respond("Root user ready")
}

/// register a user with an optional invite code.
pub async fn register_user(request: &CreateUserRequest) -> GrimoireResponse<User> {
    match &request.invite_code {
        Some(code) => redeem_code(code, Some(&request.username), None)
            .await
            .map(|(user, _)| user)
            .respond("User registered successfully"),
        None => create_account(
            &request.username,
            request.role.unwrap_or_else(super::default_role),
        )
        .await
        .respond("User registered successfully"),
    }
}

/// redeem a public invite code and return the resulting account.
pub async fn redeem_invite(
    code: &str,
    username: Option<&str>,
    node_id: Option<&str>,
) -> GrimoireResponse<RedeemedInvite> {
    redeem_code(code, username, node_id)
        .await
        .map(|(user, account_link)| RedeemedInvite { user, account_link })
        .respond_with(|redeemed| {
            if redeemed.account_link {
                "logged in via account-link code".to_string()
            } else {
                "user created successfully".to_string()
            }
        })
}

/// generate and create invite codes.
pub async fn generate_invite_codes(
    request: &CreateInviteCodeRequest,
    count: u32,
    word_count: usize,
    requesting_user: &User,
) -> GrimoireResponse<Vec<InviteCode>> {
    let codes = match generate_codes(CodeStyle::Words(word_count), count) {
        GrimoireResponse {
            data: Some(codes), ..
        } => codes,
        failed => {
            return GrimoireResponse::failure("Failed to generate invite code", failed.errors);
        }
    };
    create_invites_as(&requesting_user.id, request, &codes)
        .await
        .respond_with(|invites| format!("Generated {} invite code(s)", invites.len()))
}

/// generate a short numeric invite code for player pairing.
pub async fn create_player_pairing_code(
    grants_role: UserRole,
    max_uses: i64,
    digits: usize,
) -> GrimoireResponse<InviteCode> {
    let code = haruspex::invite::code::generate_numeric_code(digits);
    create_pairing_code(grants_role, max_uses, &code)
        .await
        .respond("player pairing code generated")
}

/// update the current user's own username.
pub async fn update_username(
    user_id: &str,
    new_username: &str,
) -> GrimoireResponse<WhoAmIResponse> {
    rename_self(user_id, new_username)
        .await
        .map(|user| WhoAmIResponse {
            user_id: user.id,
            username: user.username,
            role: user.role.to_string(),
        })
        .respond("username updated")
}

/// generate a short-lived account-link code for the caller's own account.
pub async fn generate_self_account_link(
    user_id: &str,
) -> GrimoireResponse<SelfAccountLinkResponse> {
    let code = match generate_codes(CodeStyle::Words(4), 1) {
        GrimoireResponse {
            data: Some(mut codes),
            ..
        } if !codes.is_empty() => codes.remove(0),
        failed => return GrimoireResponse::failure("failed to generate code", failed.errors),
    };
    create_self_link(user_id, &code)
        .await
        .map(|invite| SelfAccountLinkResponse {
            code,
            expires_at: invite.link_expires_at.unwrap_or(0),
        })
        .respond("account-link code generated")
}

/// check an invite code and return its data if valid.
pub async fn check_invite_code(code: &str) -> GrimoireResponse<InviteCode> {
    check_invite(code).await.respond("Invite code is valid")
}
