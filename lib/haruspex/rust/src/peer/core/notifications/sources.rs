use serde_json::json;

use crate::{
    devices::{DeviceOpKind, DeviceStatus, DeviceSuspensionReason},
    identity::PeerKey,
    inbox::{read_model::*, InboxAction, InboxQuery, InboxState, InboxStore},
    social::{FriendRequestStatus as RequestState, SocialSnapshot},
};

use super::super::{Context, PeerError};
use super::{action, entry, person, resolve};
use InboxActionRole::{Destructive, Primary, Secondary};
use InboxEntryState::{Dismissed, Ignored, Read, Resolved};

pub(super) fn requests(social: &SocialSnapshot, now: i64) -> Vec<InboxEntry> {
    let mut entries = Vec::new();
    for request in &social.pending_requests {
        if request.envelope.is_deleted() || matches!(request.status, RequestState::Unknown(_)) {
            continue;
        }
        let from = &request.from;
        let mut row = entry(
            "friend-request",
            &request.envelope.id,
            request.received_at.get(),
            Some(person(
                &from.key,
                from.card
                    .as_ref()
                    .and_then(|card| card.display_name.as_deref()),
            )),
            "inbox-summary-friend",
        );
        match request.status {
            RequestState::Pending if request.expires_at.is_none_or(|at| at.get() > now) => {
                row.actions = invite_actions();
                row.actions
                    .push(action("ignore", "requests-action-ignore", Destructive));
            }
            RequestState::Ignored => {
                resolve(&mut row, Ignored, "ignored", request.envelope.updated_at)
            }
            RequestState::Pending => {
                resolve(&mut row, Resolved, "expired", request.envelope.updated_at)
            }
            _ => resolve(
                &mut row,
                Resolved,
                request.status.as_str(),
                request.envelope.updated_at,
            ),
        }
        entries.push(row);
    }
    for request in &social.outbound_requests {
        if request.envelope.is_deleted()
            || !matches!(
                request.status,
                RequestState::Accepted | RequestState::AcceptedPendingAck | RequestState::Rejected
            )
        {
            continue;
        }
        let to = &request.to;
        entries.push(entry(
            "request-outcome",
            &request.envelope.id,
            request.envelope.updated_at,
            Some(person(
                &to.key,
                to.card
                    .as_ref()
                    .and_then(|card| card.display_name.as_deref()),
            )),
            "inbox-notification-request-outcome",
        ));
    }
    entries
}

pub(super) async fn knocks(ctx: &Context) -> Result<Vec<InboxEntry>, PeerError> {
    use crate::knock::{KnockDirection, KnockScope, KnockStatus};

    let (inbound, outbound) = ctx.knock_records().await?;
    Ok(inbound
        .into_iter()
        .chain(outbound)
        .filter_map(|knock| {
            let peer = PeerKey::parse(&knock.node_id).ok()?;
            let id = knock.id.to_string();
            let at = knock
                .processed_at
                .unwrap_or(knock.created_at)
                .saturating_mul(1000);
            if knock.direction == KnockDirection::Outbound {
                return (knock.status != KnockStatus::Pending).then(|| {
                    entry(
                        "knock-outcome",
                        &id,
                        at,
                        Some(person(&peer, None)),
                        "inbox-notification-access-outcome",
                    )
                });
            }
            // a resource knock names the app it asks into; the others keep the general line.
            let app = match &knock.scope {
                KnockScope::Resource { resource_id, .. } => Some(resource_id.clone()),
                _ => None,
            };
            let mut row = entry(
                "knock",
                &id,
                knock.created_at.saturating_mul(1000),
                Some(person(&peer, None)),
                if app.is_some() {
                    "inbox-notification-access-request-app"
                } else {
                    "inbox-notification-access-request"
                },
            );
            if let Some(app) = app {
                row.summary.values.insert("app".to_owned(), json!(app));
            }
            if knock.status == KnockStatus::Pending {
                row.actions = invite_actions();
                if matches!(knock.scope, KnockScope::Resource { .. }) {
                    row.actions.retain(|action| action.id != "accept");
                }
                row.actions
                    .push(action("ignore", "requests-action-ignore", Destructive));
            } else {
                resolve(&mut row, Resolved, knock.status.as_str(), at);
            }
            Some(row)
        })
        .collect())
}

pub(super) async fn invite_joins(ctx: &Context) -> Result<Vec<InboxEntry>, PeerError> {
    let Some(host) = ctx.options.resource_host.as_deref() else {
        return Ok(Vec::new());
    };
    let receipts = host
        .invite_join_notifications(ctx.key(), ctx.options.clock.now().get() / 1000)
        .await?;
    let apps = ctx
        .inbox()
        .list_apps()
        .await
        .map_err(|_| PeerError::Invalid("app registry unavailable"))?;
    Ok(receipts
        .into_iter()
        .map(|receipt| {
            let name = receipt
                .profile
                .as_ref()
                .map(|card| card.name.as_str())
                .filter(|name| !name.is_empty())
                .unwrap_or(&receipt.name);
            let mut redeemer = person(&receipt.redeemer, Some(name));
            let name = json!(name);
            redeemer.profile = receipt.profile;
            let mut row = entry(
                "admin-event",
                &receipt.id,
                receipt.created_at.saturating_mul(1000),
                Some(redeemer),
                "inbox-notification-member-joined",
            );
            let title = apps
                .iter()
                .find(|app| app.app == receipt.app)
                .map(|app| app.name.as_str())
                .unwrap_or(&receipt.app);
            row.summary.values = [
                ("name".into(), name),
                ("app".into(), json!(title)),
                ("role".into(), json!(receipt.role.as_str())),
            ]
            .into();
            row.target.id = receipt.app.clone();
            row.app = Some(receipt.app);
            row
        })
        .collect())
}

pub(in crate::peer::core) fn invite_actions() -> Vec<InboxEntryAction> {
    vec![
        action("accept", "inbox-action-accept", Primary),
        action("decline", "inbox-action-decline", Secondary),
    ]
}

pub(super) async fn items(ctx: &Context, social: &SocialSnapshot, now: i64) -> Vec<InboxEntry> {
    let rows = ctx
        .inbox()
        .list(&InboxQuery {
            app: None,
            states: None,
            limit: u32::MAX,
        })
        .await
        .unwrap_or_default();
    let apps = if rows
        .iter()
        .any(|row| row.kind == super::super::shares::APP_ADDED)
    {
        ctx.inbox().list_apps().await.unwrap_or_default()
    } else {
        Vec::new()
    };
    rows.into_iter()
        .filter(|row| row.expires_at > now)
        .map(|item| {
            let added = item.kind == super::super::shares::APP_ADDED;
            let kind = match item.kind.as_str() {
                kind @ ("share" | "group-invite") => kind.to_owned(),
                _ if added => item.kind.clone(),
                kind => format!("app:{}/{kind}", item.app),
            };
            let name = added.then(|| friend_name(social, &item.from)).flatten();
            let mut row = entry(
                &kind,
                &item.envelope.id,
                item.envelope.updated_at,
                Some(person(&item.from, name)),
                match kind.as_str() {
                    "share" => "inbox-summary-share",
                    "group-invite" => "inbox-summary-group",
                    _ if added => "inbox-notification-app-added",
                    _ => "inbox-notification-app",
                },
            );
            row.id = format!("item:{}", item.envelope.id);
            row.app = Some(item.app.clone());
            if kind == "share" {
                row.summary
                    .values
                    .insert("title".to_owned(), json!(item.summary.title));
            }
            if added {
                let title = apps
                    .iter()
                    .find(|app| app.app == item.app)
                    .map_or(item.app.as_str(), |app| app.name.as_str());
                let name = row.from.as_ref().map(|from| json!(from.name));
                row.summary.values = [
                    ("name".into(), name.unwrap_or_default()),
                    ("app".into(), json!(title)),
                ]
                .into();
            }
            match item.state {
                InboxState::New => {}
                InboxState::Seen => row.state = Read,
                InboxState::Dismissed => {
                    resolve(&mut row, Dismissed, "dismissed", item.envelope.updated_at)
                }
                InboxState::Accepted => {
                    resolve(&mut row, Resolved, "accepted", item.envelope.updated_at)
                }
                InboxState::Declined => {
                    resolve(&mut row, Resolved, "declined", item.envelope.updated_at)
                }
            }
            if !row.state.handled() || (kind == "share" && row.state == Dismissed) {
                if matches!(
                    item.kind.as_str(),
                    "friend-request"
                        | "friend-outcome"
                        | "device-link"
                        | "knock"
                        | "knock-outcome"
                        | "share"
                        | "group-invite"
                ) && item.actions.contains(&InboxAction::Open)
                    && !item.open.is_empty()
                {
                    row.actions.push(action("open", "inbox-open", Primary));
                }
                if item.actions.contains(&InboxAction::Dismiss) {
                    row.actions
                        .push(action("dismiss", "inbox-action-dismiss", Destructive));
                }
            }
            row
        })
        .collect()
}

/// a known contact's own name or the alias given to them, for a row that names its sender.
fn friend_name<'a>(social: &'a SocialSnapshot, key: &PeerKey) -> Option<&'a str> {
    let edge = super::super::limits::live_edge(social, key)?;
    edge.alias
        .as_deref()
        .or(edge.card.as_ref().map(|card| card.name.as_str()))
}

pub(super) async fn device_security(ctx: &Context, now: i64) -> Result<Vec<InboxEntry>, PeerError> {
    let Some(options) = &ctx.options.devices else {
        return Ok(Vec::new());
    };
    let set = match ctx.device_set(ctx.key()).await {
        Ok(Some(set)) => set,
        Ok(None)
        | Err(PeerError::Device(crate::devices::DeviceOpError::DeviceRulesTooNew { .. })) => {
            return Ok(Vec::new());
        }
        Err(error) => return Err(error),
    };
    let mut rows = Vec::new();
    for op in options.ops.list(ctx.key()).await? {
        let statement = op.statement;
        let at = statement.at.get();
        if now.saturating_sub(at) >= 7 * 86_400_000 {
            continue;
        }
        let Some(device) = set
            .devices
            .iter()
            .find(|device| device.key == statement.key)
        else {
            continue;
        };
        let how = match statement.kind {
            DeviceOpKind::AddKey
                if device.added_by.as_ref() == Some(&statement.by)
                    && device.added_at == statement.at =>
            {
                if device.status == DeviceStatus::Suspended && set.degraded.contains(&op.id) {
                    "suspended"
                } else {
                    "added"
                }
            }
            DeviceOpKind::RemoveKey
                if device.status == DeviceStatus::Suspended
                    && device.reason == Some(DeviceSuspensionReason::Dispute) =>
            {
                "suspended"
            }
            DeviceOpKind::RemoveKey
                if device.removed_by.as_ref() == Some(&statement.by)
                    && device.removed_at == Some(statement.at) =>
            {
                "removed"
            }
            _ => continue,
        };
        let mut row = security(&op.id, at, &statement.key, "inbox-notification-security");
        row.resolution = Some(InboxResolution {
            how: how.to_owned(),
            at,
        });
        rows.push(row);
    }
    rows.sort_by(super::newest);
    rows.truncate(50);
    Ok(rows)
}

pub(super) fn security(id: &str, at: i64, key: &PeerKey, summary: &str) -> InboxEntry {
    entry("security", id, at, Some(person(key, None)), summary)
}
