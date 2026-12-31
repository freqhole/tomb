use std::collections::HashMap;

use super::messages::{SummaryItem, SyncItem, SyncKind};

fn ahead(local: &[SummaryItem], remote: &[SummaryItem]) -> Vec<SyncItem> {
    let held: HashMap<_, _> = remote.iter().map(|row| (&row.item, &row.hlc)).collect();
    local
        .iter()
        .filter(|row| {
            matches!(
                row.item.kind,
                SyncKind::OwnProfile
                    | SyncKind::PeerSettings
                    | SyncKind::ChatMute
                    | SyncKind::ChatClear
                    | SyncKind::DeviceAppearance
            ) || held.get(&row.item).is_none_or(|other| &row.hlc > *other)
        })
        .map(|row| row.item.clone())
        .collect()
}

pub fn diff_summary(
    local: &[SummaryItem],
    remote: &[SummaryItem],
) -> (Vec<SyncItem>, Vec<SyncItem>) {
    (ahead(local, remote), ahead(remote, local))
}
