//! User management CLI commands: the admin commands, run as the first root
//! user, plus account creation and api keys.

use crate::plumbing::utils::CommandOutput;
use clap::Subcommand;
use grimoire::offal::Caller;
use grimoire::users::{CreateUserRequest, UserCreatedResponse, UserRole, UserService};
use serde_json::{json, Value};

#[derive(Subcommand)]
pub enum UserAction {
    /// Create a new user
    Create {
        #[command(flatten)]
        request: CreateUserRequest,
        /// Bootstrap mode (skip invite code check for first admin)
        #[arg(long)]
        bootstrap: bool,
    },
    /// API key management
    ApiKey {
        #[command(subcommand)]
        action: ApiKeyAction,
    },
    /// List users
    List {
        /// Filter by role
        #[arg(long)]
        role: Option<String>,
        /// Include deleted users
        #[arg(long)]
        include_deleted: bool,
        /// Maximum number of results
        #[arg(long, default_value = "50")]
        limit: i64,
        /// Offset for pagination
        #[arg(long, default_value = "0")]
        offset: i64,
    },
    /// Update user
    Update {
        /// User ID
        #[arg(long)]
        user_id: String,
        /// New role
        #[arg(long)]
        role: Option<String>,
    },
    /// Delete user
    Delete {
        /// User ID
        #[arg(long)]
        user_id: String,
    },
    /// Permanently delete a user account ("delete forever"; bypasses soft-delete
    /// and removes the user_accountz row plus FK references). cannot delete root
    /// or yourself.
    HardDelete {
        /// User ID
        #[arg(long)]
        user_id: String,
    },
    /// Permanently delete a peer node row (hard DELETE; bypasses soft-delete).
    /// the admin ui's "remove peer" only soft-deletes; this is reserved for cleanup.
    HardDeletePeerNode {
        /// User ID that owns the peer node
        #[arg(long)]
        user_id: String,
        /// Peer node_id (64 hex characters)
        #[arg(long)]
        node_id: String,
    },
    /// Generate invite codes
    GenerateInvites {
        /// Number of codes to generate
        #[arg(long, default_value = "1")]
        count: usize,
        /// Number of words per code
        #[arg(long, default_value = "3")]
        word_count: usize,
        /// Code type (invite or account-link); prompts when omitted
        #[arg(long)]
        code_type: Option<String>,
        /// Expiration time in hours
        #[arg(long)]
        expires_hours: Option<i64>,
        /// Role granted to users who register with this code (admin, member, viewer)
        #[arg(long)]
        role: Option<String>,
    },
    /// List invite codes
    ListInvites {
        /// Show only active codes
        #[arg(long)]
        active_only: bool,
    },
    /// Deactivate an invite code
    DeactivateInvite {
        /// Invite code
        code: String,
    },
}

#[derive(Subcommand)]
pub enum ApiKeyAction {
    /// Generate or regenerate an API key for a user
    Generate {
        /// Username to generate key for
        username: String,
    },
    /// Revoke (clear) a user's API key
    Revoke {
        /// Username to revoke key for
        username: String,
    },
    /// Show API key status for a user
    ShowStatus {
        /// Username to check
        username: String,
    },
}

type Output = CommandOutput<Value>;

/// the first root user, who runs every admin command from the cli.
async fn root_caller(service: &UserService) -> Result<Caller, Output> {
    let response = service.get_first_root_user().await;
    match response.data {
        Some(user) => Ok(Caller::new(user.id, user.username, user.role)),
        None => Err(CommandOutput::failure(
            "No root user found - run setup first",
            response.errors,
            (),
        )),
    }
}

/// run one admin command as the first root user: its data, or the failure
/// to print.
async fn admin(
    service: &UserService,
    command: &str,
    args: Value,
) -> Result<(String, Value), Output> {
    let caller = root_caller(service).await?;
    let response = grimoire::admin_dispatch::handle(command, args, &caller).await;
    if response.success {
        Ok((response.message, response.data.unwrap_or(Value::Null)))
    } else {
        Err(CommandOutput::failure(
            response.message,
            response.errors,
            (),
        ))
    }
}

fn plural(count: usize, noun: &str) -> String {
    format!("{count} {noun}{}", if count == 1 { "" } else { "s" })
}

/// ask which kind of code to make.
fn prompt_account_link() -> bool {
    use dialoguer::Select;
    let types = [
        "invite (new user registration)",
        "account-link (add passkey to existing user)",
    ];
    Select::new()
        .with_prompt("code type")
        .items(types)
        .default(0)
        .interact()
        .unwrap_or(0)
        == 1
}

/// ask which account a link code is for.
async fn prompt_link_target(service: &UserService) -> Result<String, Output> {
    let (_, users) = admin(service, "users_list", Value::Null).await?;
    let users = users.as_array().cloned().unwrap_or_default();
    if users.is_empty() {
        return Err(CommandOutput::failure(
            "No users found to link to",
            vec![],
            (),
        ));
    }
    let items: Vec<String> = users
        .iter()
        .map(|u| {
            format!(
                "{} ({})",
                u["username"].as_str().unwrap_or(""),
                u["role"].as_str().unwrap_or("")
            )
        })
        .collect();
    use dialoguer::Select;
    let selection = Select::new()
        .with_prompt("select user to generate account-link code for")
        .items(&items)
        .default(0)
        .interact()
        .unwrap_or(0);
    Ok(users[selection]["id"]
        .as_str()
        .unwrap_or_default()
        .to_string())
}

/// ask which role a new invite grants.
fn prompt_role() -> String {
    use dialoguer::Select;
    let roles = ["viewer", "member", "admin"];
    let selection = Select::new()
        .with_prompt("role to grant")
        .items(roles)
        .default(0)
        .interact()
        .unwrap_or(0);
    roles[selection].to_string()
}

/// Handle user commands
pub async fn handle_command(action: UserAction) -> Output {
    let service = UserService::new();
    match run(&service, action).await {
        Ok(output) | Err(output) => output,
    }
}

async fn run(service: &UserService, action: UserAction) -> Result<Output, Output> {
    Ok(match action {
        UserAction::Create {
            mut request,
            bootstrap,
        } => {
            // Bootstrap mode: clear invite_code and ensure admin role
            if bootstrap {
                if request.role != Some(UserRole::Admin) {
                    return Err(CommandOutput::failure(
                        "bootstrap flag can only be used with --role admin",
                        vec![],
                        (),
                    ));
                }
                request.invite_code = None;
            }
            let response = service.register_user(&request).await;
            let Some(user) = response.data.filter(|_| response.success) else {
                return Err(CommandOutput::failure(
                    response.message,
                    response.errors,
                    (),
                ));
            };
            let message = format!("User created: {}", user.username);
            CommandOutput::success(
                message,
                UserCreatedResponse {
                    id: user.id,
                    username: user.username,
                    role: user.role.to_string(),
                    created_at: user.created_at,
                },
            )
        }
        UserAction::List {
            role,
            include_deleted,
            limit,
            offset,
        } => {
            let args = json!({
                "role": role,
                "include_deleted": include_deleted,
                "limit": limit,
                "offset": offset,
            });
            let (_, users) = admin(service, "users_list", args).await?;
            let users: Vec<Value> = users
                .as_array()
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .map(|u| {
                    json!({
                        "id": u["id"],
                        "username": u["username"],
                        "role": u["role"],
                        "deleted": !u["deleted_at"].is_null(),
                    })
                })
                .collect();
            let total = users.len();
            CommandOutput::success(
                format!("Found {}", plural(total, "user")),
                json!({ "users": users, "total": total }),
            )
        }
        UserAction::Update { user_id, role } => {
            if let Some(role) = role {
                let args = json!({ "user_id": user_id, "role": role });
                admin(service, "users_update_role", args).await?;
            }
            let (_, user) = admin(service, "users_get", json!({ "user_id": user_id })).await?;
            let message = format!("User updated: {}", user["username"].as_str().unwrap_or(""));
            CommandOutput::success(message, user)
        }
        UserAction::Delete { user_id } => {
            admin(service, "users_delete", json!({ "user_id": user_id })).await?;
            CommandOutput::success(format!("User deleted: {user_id}"), Value::Null)
        }
        UserAction::HardDelete { user_id } => {
            admin(service, "users_hard_delete", json!({ "user_id": user_id })).await?;
            CommandOutput::success(format!("user permanently deleted: {user_id}"), Value::Null)
        }
        UserAction::HardDeletePeerNode { user_id, node_id } => {
            let args = json!({ "user_id": user_id, "node_id": node_id });
            admin(service, "users_hard_delete_peer_node", args).await?;
            CommandOutput::success(
                format!("peer node hard-deleted: user={user_id} node={node_id}"),
                Value::Null,
            )
        }
        UserAction::GenerateInvites {
            count,
            word_count,
            code_type,
            expires_hours,
            role,
        } => {
            let account_link = match code_type.as_deref() {
                Some(kind) => kind.eq_ignore_ascii_case("account-link"),
                None => prompt_account_link(),
            };
            let codes: Vec<Value> = if account_link {
                let user_id = prompt_link_target(service).await?;
                let args = json!({ "user_id": user_id });
                let (_, link) = admin(service, "users_generate_account_link", args).await?;
                vec![link]
            } else {
                let role = role.unwrap_or_else(prompt_role);
                let args = json!({
                    "count": count,
                    "word_count": word_count,
                    "role": role,
                    "expires_hours": expires_hours,
                });
                let (_, generated) = admin(service, "invites_generate", args).await?;
                generated["codes"].as_array().cloned().unwrap_or_default()
            };
            let codes: Vec<Value> = codes
                .into_iter()
                .map(|c| json!({ "code": c["code"], "expires_at": c["expires_at"] }))
                .collect();
            let count = codes.len();
            CommandOutput::success(
                format!("Generated {}", plural(count, "invite code")),
                json!({ "codes": codes, "count": count }),
            )
        }
        UserAction::ListInvites { active_only } => {
            let args = json!({ "active_only": active_only });
            let (_, codes) = admin(service, "invites_list", args).await?;
            let count = codes.as_array().map(Vec::len).unwrap_or(0);
            CommandOutput::success(format!("Found {}", plural(count, "invite code")), codes)
        }
        UserAction::DeactivateInvite { code } => {
            admin(service, "invites_revoke", json!({ "code": code })).await?;
            CommandOutput::success(format!("Invite code deactivated: {code}"), Value::Null)
        }
        UserAction::ApiKey { action } => api_key(service, action).await?,
    })
}

async fn api_key(service: &UserService, action: ApiKeyAction) -> Result<Output, Output> {
    let username = match &action {
        ApiKeyAction::Generate { username }
        | ApiKeyAction::Revoke { username }
        | ApiKeyAction::ShowStatus { username } => username.clone(),
    };
    let found = service.get_user_by_username(&username).await;
    let Some(user) = found.data.filter(|_| found.success) else {
        return Err(CommandOutput::failure(found.message, found.errors, ()));
    };
    match action {
        ApiKeyAction::Generate { .. } => {
            let issued = service.generate_api_key(&user.id).await;
            let Some(api_key) = issued
                .data
                .and_then(|user| user.api_key)
                .filter(|_| issued.success)
            else {
                return Err(CommandOutput::failure(issued.message, issued.errors, ()));
            };
            let message = format!(
                "API key generated for user: {username}\n\nIMPORTANT: Save this key securely!\n\nTest with:\ncurl -H 'Authorization: Bearer {api_key}' http://localhost:8080/auth/whoami"
            );
            Ok(CommandOutput::success(
                message,
                json!({ "user_id": user.id, "username": user.username, "api_key": api_key }),
            ))
        }
        ApiKeyAction::Revoke { .. } => {
            let status = service.api_key_status(&user.id).await;
            match status.data.filter(|_| status.success) {
                Some(status) if status.has_api_key => {}
                Some(_) => {
                    return Err(CommandOutput::failure(
                        "User does not have an API key",
                        vec![],
                        (),
                    ))
                }
                None => return Err(CommandOutput::failure(status.message, status.errors, ())),
            }
            let revoked = service.revoke_api_key(&user.id).await;
            if !revoked.success {
                return Err(CommandOutput::failure(revoked.message, revoked.errors, ()));
            }
            Ok(CommandOutput::success(
                format!("API key revoked for user: {username}"),
                Value::Null,
            ))
        }
        ApiKeyAction::ShowStatus { .. } => {
            let status = service.api_key_status(&user.id).await;
            let Some(status) = status.data.filter(|_| status.success) else {
                return Err(CommandOutput::failure(status.message, status.errors, ()));
            };
            let message = if status.has_api_key {
                format!("User {username} has an active API key")
            } else {
                format!("User {username} does not have an API key")
            };
            Ok(CommandOutput::success(
                message,
                json!({
                    "user_id": user.id,
                    "username": user.username,
                    "has_api_key": status.has_api_key,
                    "api_key_preview": status.api_key_preview,
                }),
            ))
        }
    }
}
