use std::{collections::HashMap, collections::VecDeque};

use crate::inbox::read_model::*;

const MINUTE: i64 = 60_000;
const MAX_PER_MINUTE: usize = 10;

pub(super) fn notification_for(
    row: &InboxEntry,
    policy: &NotificationPolicy,
    now: i64,
) -> Option<Notification> {
    if row.state != InboxEntryState::Unread
        || (row.kind != "security"
            && (policy.kinds.get(&row.kind) == Some(&false)
                || row
                    .app
                    .as_ref()
                    .is_some_and(|app| policy.apps.get(app) == Some(&false))))
    {
        return None;
    }
    let minute = (now / MINUTE % 1440) as u16;
    if policy.quiet_hours.as_ref().is_some_and(|quiet| {
        if quiet.start <= quiet.end {
            (quiet.start..quiet.end).contains(&minute)
        } else {
            minute >= quiet.start || minute < quiet.end
        }
    }) {
        return None;
    }
    let urgency = match row.kind.as_str() {
        "security" => NotificationUrgency::Alert,
        "system" => NotificationUrgency::Info,
        _ => NotificationUrgency::Normal,
    };
    let title = InboxMessage::key("inbox-notification-open");
    let chat = row.kind == "chat-message";
    let hidden = policy.preview == Some(NotificationPreview::Hidden)
        || (chat && policy.preview != Some(NotificationPreview::Full));
    let actor = (!hidden || chat).then(|| row.from.clone()).flatten();
    let group_key = if chat {
        serde_json::json!([row.kind, row.target.id]).to_string()
    } else {
        serde_json::json!([row.kind, row.app, actor.as_ref().map(|person| &person.id)]).to_string()
    };
    Some(Notification {
        id: row.id.clone(),
        entry_id: row.id.clone(),
        kind: row.kind.clone(),
        urgency,
        app: row.app.clone(),
        actor,
        body: if hidden {
            title.clone()
        } else {
            row.summary.clone()
        },
        title,
        group_key,
        created_at: row.created_at,
        target: row.target.clone(),
    })
}

#[derive(Default)]
pub(super) struct DeliveryWindow {
    recent: HashMap<String, i64>,
    deliveries: VecDeque<(i64, bool)>,
}

impl DeliveryWindow {
    pub(super) fn admits(&mut self, notification: &Notification, now: i64) -> bool {
        self.recent.retain(|_, at| now - *at < MINUTE);
        while self
            .deliveries
            .front()
            .is_some_and(|(at, _)| now - at >= MINUTE)
        {
            self.deliveries.pop_front();
        }
        let alert = notification.urgency == NotificationUrgency::Alert;
        if self.recent.contains_key(&notification.group_key)
            || self
                .deliveries
                .iter()
                .filter(|(_, is_alert)| *is_alert == alert)
                .count()
                >= MAX_PER_MINUTE
        {
            return false;
        }
        self.recent.insert(notification.group_key.clone(), now);
        self.deliveries.push_back((now, alert));
        true
    }
}

pub(super) fn coalesced(
    rows: &[InboxEntry],
    policy: &NotificationPolicy,
    now: i64,
) -> Vec<Notification> {
    let mut recent = HashMap::new();
    rows.iter()
        .filter_map(|row| {
            let notification = notification_for(row, policy, now)?;
            if recent
                .get(&notification.group_key)
                .is_some_and(|at| *at - notification.created_at < MINUTE)
            {
                return None;
            }
            recent.insert(notification.group_key.clone(), notification.created_at);
            Some(notification)
        })
        .collect()
}
