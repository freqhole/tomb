use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::hlc::{parse_hlc, MAX_CLOCK_SKEW_MS};
use crate::devices::DeviceOp;
use crate::identity::PeerKey;
use crate::protocol::{kinds::app_membership::MAX_APP_ID_CHARS, KindEntry, RegisteredKind};
use crate::record::RecordLimits;

pub const DEVICE_SYNC_FEATURE: &str = "device-sync";
/// 3 adds per-label clocks on friend edges (`alias_hlc`, `tag_hlc`) and the answer side sending back
/// what its merge changed; a session below 3 sends the old shape.
/// 4 adds chat read markers (`chat_read`, one per thread). 5 adds requester ignore markers.
/// 6 adds per-entry inbox state; notification policy is an additive settings field.
/// 7 adds per-thread chat mute state. 8 adds joined apps and private device appearance.
/// 9 adds per-thread chat clears (`chat_clear`), so a removal's deleted conversation follows.
/// 10 adds group memberships and owned groups (`peer_group_membership`, `peer_group`), so an
/// invite answered on one device is answered on all of them.
/// 11 adds the private sibling-only backup maintenance record (`backup_maintenance`), under
/// the same whole-row rule with its own merge.
pub const DEVICE_SYNC_VERSION: u32 = BACKUP_MAINTENANCE_VERSION;
const BACKUP_MAINTENANCE_VERSION: u32 = 11;
const GROUP_VERSION: u32 = 10;
const CHAT_CLEAR_VERSION: u32 = 9;
pub(crate) const JOINED_APP_VERSION: u32 = 8;
const DEVICE_APPEARANCE_VERSION: u32 = 8;
pub(crate) const DEVICE_APPEARANCE: &str = "device_appearance";
pub(crate) const JOINED_APP_KIND: &str = "peer_joined_app";
pub(crate) const GROUP_KIND: &str = "peer_group";
pub(crate) const MEMBERSHIP_KIND: &str = "peer_group_membership";
pub(crate) const BACKUP_MAINTENANCE_KIND: &str = "backup_maintenance";

/// stored opaque rows that sync whole: the value travels as is and the latest HLC wins, except
/// the backup maintenance record, which merges by generation first.
pub(crate) fn opaque_sync_kind(kind: &str) -> bool {
    matches!(
        kind,
        JOINED_APP_KIND | GROUP_KIND | MEMBERSHIP_KIND | BACKUP_MAINTENANCE_KIND
    )
}
pub(crate) const LABEL_CLOCKS_VERSION: u32 = 3;
pub(crate) const MAX_BYTES: usize = 256 * 1024;
pub(crate) const MAX_ITEMS: usize = 500;
pub(crate) const MAX_RECORDS: usize = 200;
pub(crate) const MAX_HOSTED_APPS: usize = 128;
pub(crate) const MAX_HOSTED_APPS_BYTES: usize = 16 * 1024;
const MAX_OPS: usize = 1000;

pub(crate) fn valid_hosted_app(app: &str) -> bool {
    !app.is_empty() && app.chars().count() <= 256
}

pub(crate) fn valid_hosted_apps(apps: &[String]) -> bool {
    apps.len() <= MAX_HOSTED_APPS
        && apps.iter().all(|app| valid_hosted_app(app))
        && apps.windows(2).all(|pair| pair[0] < pair[1])
        && serde_json::to_vec(apps).is_ok_and(|bytes| bytes.len() <= MAX_HOSTED_APPS_BYTES)
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum SyncKind {
    FriendEdge,
    PendingRequest,
    OutboundRequest,
    OwnProfile,
    PeerSettings,
    DeviceActivity,
    DeviceAppearance,
    ChatRead,
    ChatMute,
    ChatClear,
    IgnoredIdentity,
    InboxEntryState,
    PeerJoinedApp,
    PeerGroupMembership,
    PeerGroup,
    BackupMaintenance,
}

impl SyncKind {
    pub(crate) fn supports(&self, version: u32) -> bool {
        match self {
            Self::DeviceActivity => version >= 2,
            Self::DeviceAppearance => version >= DEVICE_APPEARANCE_VERSION,
            Self::ChatRead => version >= 4,
            Self::ChatMute => version >= 7,
            Self::ChatClear => version >= CHAT_CLEAR_VERSION,
            Self::IgnoredIdentity => version >= 5,
            Self::InboxEntryState => version >= 6,
            Self::PeerJoinedApp => version >= JOINED_APP_VERSION,
            Self::PeerGroupMembership | Self::PeerGroup => version >= GROUP_VERSION,
            Self::BackupMaintenance => version >= BACKUP_MAINTENANCE_VERSION,
            _ => true,
        }
    }
}
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct SyncItem {
    pub kind: SyncKind,
    pub id: String,
}

impl SyncItem {
    pub(crate) fn bounded(&self) -> bool {
        if self.kind == SyncKind::PeerJoinedApp {
            return self.id.len() <= RecordLimits::DEFAULT.max_bytes
                && self.id.split_once('/').is_some_and(|(authority, app)| {
                    !app.is_empty()
                        && app.chars().count() <= MAX_APP_ID_CHARS
                        && PeerKey::parse(authority)
                            .and_then(|key| key.canonical_text())
                            .is_ok_and(|key| key == authority)
                });
        }
        if matches!(
            self.kind,
            SyncKind::PeerGroupMembership | SyncKind::PeerGroup
        ) {
            return !self.id.is_empty() && self.id.len() <= RecordLimits::DEFAULT.max_bytes;
        }
        !self.id.is_empty() && self.id.encode_utf16().count() <= 256
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SummaryItem {
    #[serde(flatten)]
    pub item: SyncItem,
    pub hlc: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SkewItem {
    #[serde(flatten)]
    pub item: SyncItem,
    pub ahead: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SyncMessage {
    #[serde(default = "one")]
    pub v: u8,
    #[serde(flatten)]
    pub body: SyncMessageBody,
}

fn one() -> u8 {
    1
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum SyncMessageBody {
    #[serde(rename = "haruspex:sync-summary")]
    Summary {
        identity: PeerKey,
        items: Vec<SummaryItem>,
        #[serde(skip_serializing_if = "Option::is_none")]
        more: Option<bool>,
        page: u64,
        #[serde(rename = "hostedApps", skip_serializing_if = "Option::is_none")]
        hosted_apps: Option<Vec<String>>,
    },
    #[serde(rename = "haruspex:sync-want")]
    Want { items: Vec<SyncItem> },
    #[serde(rename = "haruspex:sync-records")]
    Records {
        records: Vec<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        more: Option<bool>,
    },
    #[serde(rename = "haruspex:sync-ops")]
    Ops { ops: Vec<DeviceOp> },
    #[serde(rename = "haruspex:sync-skew")]
    Skew { items: Vec<SkewItem> },
}

impl RegisteredKind for SyncMessage {
    fn message_type(&self) -> &str {
        match self.body {
            SyncMessageBody::Summary { .. } => "haruspex:sync-summary",
            SyncMessageBody::Want { .. } => "haruspex:sync-want",
            SyncMessageBody::Records { .. } => "haruspex:sync-records",
            SyncMessageBody::Ops { .. } => "haruspex:sync-ops",
            SyncMessageBody::Skew { .. } => "haruspex:sync-skew",
        }
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}

fn within_bounds(message: &SyncMessage) -> bool {
    let fits_frame = || serde_json::to_vec(message).is_ok_and(|bytes| bytes.len() <= MAX_BYTES);
    message.v == 1
        && match &message.body {
            SyncMessageBody::Summary {
                items,
                page,
                hosted_apps,
                ..
            } => {
                *page < (1 << 53)
                    && items.len() <= MAX_ITEMS
                    && items.iter().all(|row| {
                        row.item.bounded() && (row.hlc.is_empty() || parse_hlc(&row.hlc).is_some())
                    })
                    && hosted_apps
                        .as_ref()
                        .is_none_or(|apps| *page == 0 && valid_hosted_apps(apps))
            }
            SyncMessageBody::Want { items } => {
                items.len() <= MAX_ITEMS && items.iter().all(SyncItem::bounded)
            }
            SyncMessageBody::Records { records, .. } => {
                records.len() <= MAX_RECORDS && fits_frame()
            }
            SyncMessageBody::Ops { ops } => {
                ops.len() <= MAX_OPS
                    && ops.iter().all(|op| {
                        let id =
                            |text: &str| !text.is_empty() && text.encode_utf16().count() <= 128;
                        let signature = |signature: &crate::identity::Signature| {
                            (1..=32).contains(&signature.suite.len())
                                && signature.value.encode_utf16().count() <= 16 * 1024
                        };
                        id(&op.id)
                            && op.statement.deps.len() <= 64
                            && op.statement.deps.iter().all(|dep| id(dep))
                            && !op.statement.has_private_appearance()
                            && signature(&op.signature)
                            && op.accepted.as_ref().is_none_or(signature)
                    })
                    && fits_frame()
            }
            SyncMessageBody::Skew { items } => {
                items.len() <= MAX_RECORDS
                    && items.iter().all(|row| {
                        row.item.bounded() && row.ahead > MAX_CLOCK_SKEW_MS && row.ahead < (1 << 53)
                    })
            }
        }
}

fn checked(message: &SyncMessage, version: u32) -> Result<(), serde_json::Error> {
    let supports = match &message.body {
        SyncMessageBody::Summary { items, .. } => {
            items.iter().all(|row| row.item.kind.supports(version))
        }
        SyncMessageBody::Want { items } => items.iter().all(|row| row.kind.supports(version)),
        SyncMessageBody::Skew { items } => items.iter().all(|row| row.item.kind.supports(version)),
        _ => true,
    };
    if supports && within_bounds(message) {
        Ok(())
    } else {
        Err(<serde_json::Error as serde::de::Error>::custom(
            "sync message is outside its bounds",
        ))
    }
}

fn decode<const VERSION: u32>(value: Value) -> Result<SyncMessage, serde_json::Error> {
    let message = serde_json::from_value(value)?;
    checked(&message, VERSION)?;
    Ok(message)
}

fn encode<const VERSION: u32>(message: &SyncMessage) -> Result<Value, serde_json::Error> {
    checked(message, VERSION)?;
    serde_json::to_value(message)
}

const fn registry<const VERSION: u32>() -> [KindEntry<SyncMessage>; 5] {
    [
        KindEntry::haruspex(
            "haruspex:sync-summary",
            false,
            1,
            decode::<VERSION>,
            encode::<VERSION>,
        ),
        KindEntry::haruspex(
            "haruspex:sync-want",
            true,
            1,
            decode::<VERSION>,
            encode::<VERSION>,
        ),
        KindEntry::haruspex(
            "haruspex:sync-records",
            false,
            1,
            decode::<VERSION>,
            encode::<VERSION>,
        ),
        KindEntry::haruspex(
            "haruspex:sync-ops",
            false,
            1,
            decode::<VERSION>,
            encode::<VERSION>,
        ),
        KindEntry::haruspex(
            "haruspex:sync-skew",
            false,
            1,
            decode::<VERSION>,
            encode::<VERSION>,
        ),
    ]
}

pub static SYNC_MESSAGE_KINDS: &[KindEntry<SyncMessage>] = &registry::<1>();
pub(crate) static SYNC_MESSAGE_KINDS_V2: &[KindEntry<SyncMessage>] = &registry::<2>();
pub(crate) static SYNC_MESSAGE_KINDS_V4: &[KindEntry<SyncMessage>] = &registry::<4>();
pub(crate) static SYNC_MESSAGE_KINDS_V5: &[KindEntry<SyncMessage>] = &registry::<5>();
pub(crate) static SYNC_MESSAGE_KINDS_V6: &[KindEntry<SyncMessage>] = &registry::<6>();
pub(crate) static SYNC_MESSAGE_KINDS_V7: &[KindEntry<SyncMessage>] = &registry::<7>();
pub(crate) static SYNC_MESSAGE_KINDS_V8: &[KindEntry<SyncMessage>] =
    &registry::<JOINED_APP_VERSION>();
pub(crate) static SYNC_MESSAGE_KINDS_V9: &[KindEntry<SyncMessage>] =
    &registry::<CHAT_CLEAR_VERSION>();
pub(crate) static SYNC_MESSAGE_KINDS_V10: &[KindEntry<SyncMessage>] = &registry::<GROUP_VERSION>();
pub(crate) static SYNC_MESSAGE_KINDS_V11: &[KindEntry<SyncMessage>] =
    &registry::<BACKUP_MAINTENANCE_VERSION>();

#[cfg(test)]
#[test]
fn linked_hosted_apps_summary_bounds() {
    use crate::identity::Ed25519Signer;
    use serde_json::json;

    let claimant = Ed25519Signer::from_seed(&[15; 32]);
    let mut body = json!({
        "type": "haruspex:sync-summary", "identity": claimant.key(), "items": [],
        "page": 0, "more": false, "hostedApps": ["app-a", "app-b"],
    });
    assert!(decode::<6>(body.clone()).is_ok());
    body["page"] = json!(1);
    assert!(decode::<6>(body.clone()).is_err());
    body["page"] = json!(0);
    for apps in [
        json!(["app-a", "app-a"]),
        json!([""]),
        json!((0..=MAX_HOSTED_APPS)
            .map(|i| format!("{i:03}"))
            .collect::<Vec<_>>()),
        json!((0..MAX_HOSTED_APPS)
            .map(|i| format!("{i:03}{}", "x".repeat(200)))
            .collect::<Vec<_>>()),
    ] {
        body["hostedApps"] = apps;
        assert!(decode::<6>(body.clone()).is_err());
    }
}
