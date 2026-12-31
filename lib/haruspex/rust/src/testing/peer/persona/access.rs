//! app access commands shared by personas, cast directors and scenario steps.

use crate::{
    acl::Role,
    identity::PeerKey,
    knock::KnockStatus,
    peer::{
        admin::{
            AdminError, AdminInviteOptions, AdminMemberListOptions, AdminMemberStatus,
            AdminRequest, AdminRequestDecision, AdminResource, AdminResourceKind,
        },
        KnockAnswer, KnockAnswerOptions, PeerCore, PeerSnapshot,
    },
    testing::peer::world::pending_knocks,
};

use super::{words, PersonaRoster};

/// the state summary for asks still out and apps this peer joined.
pub(crate) fn access_state(snapshot: &PeerSnapshot) -> String {
    let asks = snapshot
        .knocks_out
        .iter()
        .filter(|row| row.status == KnockStatus::Pending)
        .count();
    let mut apps: Vec<_> = snapshot
        .joined_apps
        .iter()
        .map(|joined| joined.app.as_str())
        .collect();
    apps.sort_unstable();
    apps.dedup();
    let apps = if apps.is_empty() {
        "none".to_owned()
    } else {
        apps.join(", ")
    };
    format!("asks out {asks}, joined apps {apps}")
}

/// compares names by their words, so `yard-01` matches `yard 01`.
fn same_name(left: &str, right: &str) -> bool {
    let left = words(left);
    let right = words(right);
    !left.is_empty()
        && left.len() == right.len()
        && left
            .iter()
            .zip(&right)
            .all(|(left, right)| left.eq_ignore_ascii_case(right))
}

/// a requester named by cast name, peer key, or `all`.
enum Requester {
    All,
    Named { name: String, key: Option<String> },
}

impl Requester {
    fn parse(cast: &PersonaRoster, text: &str) -> Result<Self, String> {
        if text.eq_ignore_ascii_case("all") {
            return Ok(Self::All);
        }
        let roster = cast.read().map_err(|error| error.to_string())?;
        let key = roster
            .values()
            .find(|member| same_name(&member.name, text))
            .map(|member| member.key.clone())
            .or_else(|| PeerKey::parse(text).ok())
            .map(|key| key.canonical_text())
            .transpose()
            .map_err(|error| error.to_string())?;
        Ok(Self::Named {
            name: text.to_owned(),
            key,
        })
    }

    fn key(&self) -> Option<&str> {
        match self {
            Self::All => None,
            Self::Named { key, .. } => key.as_deref(),
        }
    }

    fn matches_request(&self, request: &AdminRequest) -> bool {
        match self {
            Self::All => true,
            Self::Named { name, key } => {
                key.as_deref().is_some_and(|key| {
                    request.node_id == key
                        || request.trust.as_ref().is_some_and(|trust| {
                            trust.requester_identity.canonical_text().ok().as_deref() == Some(key)
                        })
                }) || same_name(&request.name, name)
            }
        }
    }
}

fn decided(approve: bool, count: usize) -> String {
    format!(
        "i {} {count} access request{}.",
        if approve { "approved" } else { "denied" },
        if count == 1 { "" } else { "s" }
    )
}

fn parse_role(text: Option<&&str>) -> Result<Role, String> {
    text.map_or(Ok(Role::Viewer), |role| {
        role.parse()
            .map_err(|_| "i couldn't use that role.".to_owned())
    })
}

/// runs an app host command on a peer that administers the app; `None` when it doesn't.
pub async fn host_access_command(
    peer: &PeerCore,
    cast: &PersonaRoster,
    text: &str,
) -> Result<Option<String>, String> {
    let mut parts = text.split_whitespace();
    let name = parts.next().unwrap_or_default();
    let args: Vec<_> = parts.collect();
    let Some(app) = args.first().copied() else {
        return Ok(None);
    };
    let admin = match peer
        .admin(AdminResource {
            kind: AdminResourceKind::App,
            id: app.to_owned(),
        })
        .await
    {
        Ok(admin) => admin,
        Err(AdminError::NotAdmin | AdminError::NotFound | AdminError::NotImplemented) => {
            return Ok(None)
        }
        Err(error) => return Err(error.to_string()),
    };
    let reply = match (name, &args[1..]) {
        ("/approve-access", [from] | [from, _]) | ("/deny-access", [from]) => {
            let approve = name == "/approve-access";
            let role = match parse_role(args.get(2)) {
                Ok(role) => role,
                Err(reply) => return Ok(Some(reply)),
            };
            let requester = Requester::parse(cast, from)?;
            let requests = admin
                .list_requests(false)
                .await
                .map_err(|error| error.to_string())?;
            let matched: Vec<_> = requests
                .iter()
                .filter(|request| requester.matches_request(request))
                .collect();
            if matched.is_empty() {
                return Ok(Some("i don't have a matching access request.".into()));
            }
            for request in &matched {
                let decision = if approve {
                    AdminRequestDecision::Accept {
                        role,
                        expires_at: None,
                    }
                } else {
                    AdminRequestDecision::Deny
                };
                admin
                    .decide_request(&request.id, decision, None)
                    .await
                    .map_err(|error| error.to_string())?;
            }
            decided(approve, matched.len())
        }
        ("/invite-link", rest) if rest.len() <= 2 => {
            let uses = match rest.first().map(|uses| uses.parse::<u32>()) {
                Some(Ok(uses)) => Some(uses),
                Some(Err(_)) => return Ok(Some("i couldn't use that invite count.".into())),
                None => None,
            };
            let role = match parse_role(rest.get(1)) {
                Ok(role) => role,
                Err(reply) => return Ok(Some(reply)),
            };
            let codes = admin
                .generate_invites(
                    AdminInviteOptions {
                        role,
                        count: Some(1),
                        word_count: None,
                        expires_hours: Some(24),
                        uses,
                        recipient: None,
                    },
                    None,
                )
                .await;
            let code = match codes.as_deref() {
                Ok([code, ..]) => code.clone(),
                Ok([]) | Err(AdminError::InvalidOptions | AdminError::InvalidRole) => {
                    return Ok(Some("i couldn't make that invite.".into()))
                }
                Err(error) => return Err(error.to_string()),
            };
            let authority = peer
                .snapshot()
                .await
                .map_err(|error| error.to_string())?
                .social
                .local_peer
                .canonical_text()
                .map_err(|error| error.to_string())?;
            format!("send this to a bot: /redeem-invite {authority} {app} {code}")
        }
        ("/remove-member", [member]) => {
            let members = admin
                .list_members(AdminMemberListOptions::default())
                .await
                .map_err(|error| error.to_string())?;
            let Some(found) = members.iter().find(|row| {
                row.status == AdminMemberStatus::Active
                    && (row.id == *member || same_name(&row.name, member))
            }) else {
                return Ok(Some("i couldn't find that member.".into()));
            };
            match admin.remove_member(&found.id, None).await {
                Ok(()) => format!("i removed {member} from {app}."),
                Err(AdminError::RootProtected | AdminError::LastAdmin) => {
                    format!("i can't remove {member} from {app}.")
                }
                Err(error) => return Err(error.to_string()),
            }
        }
        _ => format!("i couldn't use {name}."),
    };
    Ok(Some(reply))
}

/// answers incoming app knocks on a peer with no admin writer for the app.
pub(crate) async fn answer_knocks(
    peer: &PeerCore,
    cast: &PersonaRoster,
    approve: bool,
    app: &str,
    from: &str,
    role: Option<Role>,
) -> Result<String, String> {
    let requester = Requester::parse(cast, from)?;
    if matches!(requester, Requester::Named { key: None, .. }) {
        return Ok("i couldn't find that cast member or peer key.".into());
    }
    let snapshot = peer.snapshot().await.map_err(|error| error.to_string())?;
    let ids: Vec<_> = pending_knocks(&snapshot.knocks_in, Some(app), requester.key())
        .map(|row| row.id)
        .collect();
    if ids.is_empty() {
        return Ok("i don't have a matching access request.".into());
    }
    let (decision, role) = if approve {
        (KnockAnswer::Accept, role)
    } else {
        (KnockAnswer::Deny, None)
    };
    for id in &ids {
        peer.access()
            .respond_to_knock(
                *id,
                decision,
                KnockAnswerOptions {
                    role,
                    expires_at: None,
                },
            )
            .await
            .map_err(|error| error.to_string())?;
    }
    Ok(decided(approve, ids.len()))
}
