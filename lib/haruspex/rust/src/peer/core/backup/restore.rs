//! restoring from a `.haruspex-backup` file: open it with the recovery code, let the backup key
//! sign one recovery of a fresh device key, and import chat history into empty conversations
//! only. nothing here touches the network; the twin of the typescript `restore.ts`.

use std::collections::HashSet;

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};
use zod_gen_derive::ZodSchema;

use crate::{
    backup::{
        open_file, parse_recovery_string, unwrap_backup_seed, BackupError, BackupScope,
        BundleInvalid, RecoveryCode, SealedBackupKey,
    },
    devices::{
        admit_device_ops, create_recover_key, derive_device_set, BackupKeyEntry, BackupKeyStatus,
        DeviceLimits, DeviceOp, DeviceOpError, DeviceSet, DeviceStatus, NewDevice,
    },
    identity::{Ed25519Signer, PeerKey},
    peer::avatar::hash as avatar_hash,
    protocol::GroupCard,
    social::{validate_avatar, validate_bio, validate_display_name, SocialStore, UnixMillis},
};

use super::super::{
    chat::{
        import_conversation, ChatDeletion, ChatEdited, ChatReaction, ChatReply, StoredChatMessage,
        ThreadRecord, CHAT_CONTENT_TYPE,
    },
    DeviceIcon, PeerError,
};

const MAX_OPS: usize = 1024;
const MAX_DEPS: usize = 512;
const MAX_FRIENDS: usize = 5000;
const MAX_APPS: usize = 1000;
const MAX_GROUPS: usize = 256;
const MAX_THREADS: usize = 5000;
const MAX_MESSAGES: usize = 100_000;
const MAX_MEMBERS: usize = 256;
const MAX_REACTIONS: usize = 256;
const MAX_HUBS: usize = 8;
const MAX_SAFE: u64 = (1 << 53) - 1;
const CHAT_EDIT_MAX: u32 = 10;
const AVATAR_PREFIXES: &[&str] = &[
    "data:image/png;base64,",
    "data:image/jpeg;base64,",
    "data:image/webp;base64,",
];
const EDIT_NONCE_DOMAIN: &str = "haruspex/backup-import-edit/v1";

/// why a restore did not happen, each a distinct screen.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[non_exhaustive]
pub enum RestoreRefusal {
    /// a wrong or mistyped code.
    #[serde(rename = "code_invalid")]
    CodeInvalid,
    /// a newer recovery string.
    #[serde(rename = "code_unsupported")]
    CodeUnsupported,
    /// not a backup file, damaged, or over its caps.
    #[serde(rename = "file_unreadable")]
    FileUnreadable,
    /// the history needs a newer version.
    #[serde(rename = "rules_too_new")]
    RulesTooNew,
    /// the code was revoked or replaced, or the identity retired.
    #[serde(rename = "no_longer_works")]
    NoLongerWorks,
    /// another recovery stands.
    #[serde(rename = "already_used")]
    AlreadyUsed,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{detail}")]
pub struct RestoreRefused {
    pub refusal: RestoreRefusal,
    pub detail: String,
}

impl RestoreRefused {
    fn new(refusal: RestoreRefusal, detail: impl Into<String>) -> Self {
        Self {
            refusal,
            detail: detail.into(),
        }
    }
}

/// the restore refusal for a failure opening the file.
impl From<BackupError> for RestoreRefused {
    fn from(error: BackupError) -> Self {
        use RestoreRefusal::*;
        match error {
            BackupError::RecoveryCodeInvalid => {
                Self::new(CodeInvalid, "the recovery code is not valid")
            }
            BackupError::RecoveryCodeUnsupported => {
                Self::new(CodeUnsupported, "this recovery code needs a newer version")
            }
            BackupError::BundleInvalid(BundleInvalid::WrongKey) => {
                Self::new(CodeInvalid, "the recovery code does not open this file")
            }
            BackupError::BundleInvalid(reason) => Self::new(
                FileUnreadable,
                format!("the backup file is not readable: {}", reason.code()),
            ),
            _ => Self::new(FileUnreadable, "the backup file is not readable"),
        }
    }
}

fn nullable<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    Option::<T>::deserialize(deserializer)
}

fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct FileAvatar {
    pub(crate) hash: String,
    pub(crate) data: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct FileProfile {
    pub(crate) name: String,
    #[serde(deserialize_with = "nullable")]
    pub(crate) bio: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub(crate) accent: Option<i64>,
    #[serde(deserialize_with = "nullable")]
    pub(crate) avatar: Option<FileAvatar>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct FileSettings {
    #[serde(default, deserialize_with = "present")]
    presence: Option<String>,
    #[serde(default, deserialize_with = "present")]
    requests: Option<String>,
    #[serde(default, deserialize_with = "present")]
    knocks: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct FileFriend {
    peer: PeerKey,
    status: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct FileApp {
    authority: PeerKey,
    app: String,
    joined_at: u64,
    #[serde(default, deserialize_with = "present")]
    title: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct FileDeviceName {
    key: PeerKey,
    #[serde(default, deserialize_with = "present")]
    label: Option<String>,
    #[serde(default, deserialize_with = "present")]
    #[allow(dead_code)]
    icon: Option<DeviceIcon>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct FileGroup {
    id: String,
    owner: PeerKey,
    relationship: String,
    card: Value,
    #[serde(default, deserialize_with = "present")]
    members: Option<Vec<PeerKey>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct FileReply {
    to: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct FileMessage {
    id: String,
    #[serde(rename = "threadId")]
    thread_id: String,
    author: PeerKey,
    #[serde(rename = "sentAt")]
    sent_at: u64,
    text: String,
    #[serde(rename = "contentType")]
    content_type: String,
    #[serde(default, deserialize_with = "present")]
    reply: Option<FileReply>,
    #[serde(default, deserialize_with = "present")]
    reactions: Option<Vec<ChatReaction>>,
    #[serde(default, deserialize_with = "present")]
    edited: Option<ChatEdited>,
    #[serde(default, deserialize_with = "present")]
    deleted: Option<ChatDeletion>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct FileConversation {
    pub(crate) thread: ThreadRecord,
    pub(crate) messages: Vec<FileMessage>,
}

/// the closed plaintext of a backup file (docs/haruspex-backup-file-spec.md): unknown or missing
/// fields refuse.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct BackupPayload {
    pub(crate) identity: PeerKey,
    pub(crate) created_at: u64,
    pub(crate) device_ops: Vec<DeviceOp>,
    pub(crate) backup_key: SealedBackupKey,
    relay_hubs: Vec<PeerKey>,
    device_names: Vec<FileDeviceName>,
    pub(crate) profile: FileProfile,
    settings: FileSettings,
    friends: Vec<FileFriend>,
    apps: Vec<FileApp>,
    #[serde(default, deserialize_with = "present")]
    groups: Option<Vec<FileGroup>>,
    #[serde(default, deserialize_with = "present")]
    pub(crate) chat: Option<Vec<FileConversation>>,
}

fn text(key: &PeerKey) -> Option<String> {
    key.canonical_text().ok()
}

/// strictly ascending, so also unique.
fn ascending<T: Ord>(items: &[T]) -> bool {
    items.windows(2).all(|pair| pair[0] < pair[1])
}

fn keys(keys: &[PeerKey]) -> Option<Vec<String>> {
    keys.iter().map(text).collect()
}

fn chars(value: &str, most: usize) -> bool {
    (1..=most).contains(&value.chars().count())
}

fn time(value: u64) -> bool {
    value <= MAX_SAFE
}

fn hex64(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn b64url(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn chat_id(value: &str) -> bool {
    chars(value, 128)
}

fn valid_message(message: &FileMessage, thread: &str) -> bool {
    let reactions_ok = message.reactions.as_ref().is_none_or(|reactions| {
        (1..=MAX_REACTIONS).contains(&reactions.len())
            && ascending(&reactions.iter().map(|r| r.key.as_str()).collect::<Vec<_>>())
            && reactions.iter().all(|reaction| {
                chat_id(&reaction.key)
                    && (1..=MAX_REACTIONS).contains(&reaction.by.len())
                    && keys(&reaction.by).is_some_and(|by| ascending(&by))
            })
    });
    chat_id(&message.id)
        && message.thread_id == thread
        && time(message.sent_at)
        && message.text.chars().count() <= 4000
        && message.content_type == CHAT_CONTENT_TYPE
        && message
            .reply
            .as_ref()
            .is_none_or(|reply| chat_id(&reply.to))
        && reactions_ok
        && message
            .edited
            .as_ref()
            .is_none_or(|edited| edited.at >= 0 && (1..=CHAT_EDIT_MAX).contains(&edited.count))
        && message
            .deleted
            .as_ref()
            .is_none_or(|deleted| deleted.at >= 0)
        && (message.deleted.is_none()
            || (message.text.is_empty()
                && message.reply.is_none()
                && message.reactions.is_none()
                && message.edited.is_none()))
}

fn valid_conversation(conversation: &FileConversation) -> bool {
    let thread = &conversation.thread;
    let members: HashSet<_> = thread.members.iter().collect();
    let messages = &conversation.messages;
    let ids: HashSet<_> = messages.iter().map(|message| &message.id).collect();
    chat_id(&thread.thread_id)
        && (1..=MAX_MEMBERS).contains(&thread.members.len())
        && members.len() == thread.members.len()
        && thread.created_at >= 0
        && messages
            .iter()
            .all(|message| valid_message(message, &thread.thread_id))
        && messages.windows(2).all(|pair| {
            (pair[0].sent_at, pair[0].id.as_str()) < (pair[1].sent_at, pair[1].id.as_str())
        })
        && ids.len() == messages.len()
}

fn valid_group(group: &FileGroup) -> bool {
    let card_ok = group
        .card
        .as_object()
        .is_some_and(|card| !card.contains_key("avatar"))
        && serde_json::from_value::<GroupCard>(group.card.clone()).is_ok();
    let members_ok = group.members.as_ref().is_none_or(|members| {
        members.len() <= MAX_MEMBERS && keys(members).is_some_and(|members| ascending(&members))
    });
    chars(&group.id, 128)
        && matches!(group.relationship.as_str(), "owned" | "joined")
        && (group.relationship == "owned") == group.members.is_some()
        && card_ok
        && members_ok
}

fn valid_profile(profile: &FileProfile) -> bool {
    validate_display_name(&profile.name).is_ok()
        && !profile.name.trim().is_empty()
        && profile
            .bio
            .as_deref()
            .is_none_or(|bio| validate_bio(bio).is_ok())
        && profile
            .accent
            .is_none_or(|accent| accent.unsigned_abs() <= MAX_SAFE)
        && profile.avatar.as_ref().is_none_or(|avatar| {
            avatar_hash(&avatar.data) == avatar.hash
                && validate_avatar(&avatar.data).is_ok()
                && avatar.hash == avatar.hash.to_lowercase()
                && AVATAR_PREFIXES
                    .iter()
                    .any(|prefix| avatar.data.starts_with(prefix))
        })
}

fn valid_ops(raw: &Value, ops: &[DeviceOp]) -> bool {
    // a closed op: whatever does not serialize back exactly was unknown or malformed.
    let closed = serde_json::to_value(ops).is_ok_and(|value| &value == raw);
    let ids: Vec<&str> = ops.iter().map(|op| op.id.as_str()).collect();
    closed
        && (1..=MAX_OPS).contains(&ops.len())
        && ascending(&ids)
        && ops.iter().all(|op| {
            let deps = &op.statement.deps;
            hex64(&op.id)
                && deps.len() <= MAX_DEPS
                && deps.iter().all(|dep| hex64(dep))
                && ascending(deps)
        })
}

impl BackupPayload {
    /// mirrors the typescript `smallPayloadSchema` / `fullPayloadSchema` refinements.
    fn valid(&self, scope: BackupScope, raw: &Value) -> bool {
        let full = scope == BackupScope::Full;
        let wrapped = &self.backup_key.wrapped;
        let suite = &wrapped.suite;
        let settings = &self.settings;
        let names: Option<Vec<String>> = self
            .device_names
            .iter()
            .map(|name| text(&name.key))
            .collect();
        let friends: Option<Vec<String>> = self
            .friends
            .iter()
            .map(|friend| text(&friend.peer))
            .collect();
        let apps: Option<Vec<(String, &str)>> = self
            .apps
            .iter()
            .map(|app| Some((text(&app.authority)?, app.app.as_str())))
            .collect();
        let groups_ok = self.groups.as_ref().is_none_or(|groups| {
            let order: Option<Vec<(String, &str)>> = groups
                .iter()
                .map(|group| Some((text(&group.owner)?, group.id.as_str())))
                .collect();
            groups.len() <= MAX_GROUPS
                && order.is_some_and(|order| ascending(&order))
                && groups.iter().all(valid_group)
        });
        let chat_ok = self.chat.as_ref().is_none_or(|chat| {
            let order: Vec<&str> = chat
                .iter()
                .map(|conversation| conversation.thread.thread_id.as_str())
                .collect();
            chat.len() <= MAX_THREADS
                && ascending(&order)
                && chat.iter().map(|c| c.messages.len()).sum::<usize>() <= MAX_MESSAGES
                && chat.iter().all(valid_conversation)
        });
        self.groups.is_some() == full
            && self.chat.is_some() == full
            && text(&self.identity).is_some()
            && time(self.created_at)
            && raw
                .get("device_ops")
                .is_some_and(|value| valid_ops(value, &self.device_ops))
            && chars(&suite.id, 64)
            && suite.version >= 1
            && b64url(&wrapped.nonce, 16)
            && b64url(&wrapped.ciphertext, 64)
            && self.relay_hubs.len() <= MAX_HUBS
            && keys(&self.relay_hubs).is_some_and(|hubs| ascending(&hubs))
            && self.device_names.len() <= MAX_OPS
            && names.is_some_and(|names| ascending(&names))
            && self
                .device_names
                .iter()
                .all(|name| name.label.as_deref().is_none_or(|label| chars(label, 64)))
            && valid_profile(&self.profile)
            && settings
                .presence
                .as_deref()
                .is_none_or(|value| matches!(value, "nobody" | "friends" | "everyone"))
            && settings
                .requests
                .as_deref()
                .is_none_or(|value| matches!(value, "allowed" | "not_allowed"))
            && settings
                .knocks
                .as_deref()
                .is_none_or(|value| matches!(value, "friends" | "off"))
            && self.friends.len() <= MAX_FRIENDS
            && friends.is_some_and(|friends| ascending(&friends))
            && self
                .friends
                .iter()
                .all(|friend| matches!(friend.status.as_str(), "accepted" | "allowed"))
            && self.apps.len() <= MAX_APPS
            && apps.is_some_and(|apps| ascending(&apps))
            && self.apps.iter().all(|app| {
                chars(&app.app, 256)
                    && time(app.joined_at)
                    && app.title.as_deref().is_none_or(|title| chars(title, 256))
            })
            && groups_ok
            && chat_ok
    }
}

/// a file opened and validated with its recovery code. the code is erased on drop.
pub struct OpenedBackup {
    pub scope: BackupScope,
    pub(crate) payload: BackupPayload,
    code: RecoveryCode,
}

impl std::fmt::Debug for OpenedBackup {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OpenedBackup")
            .field("scope", &self.scope)
            .finish_non_exhaustive()
    }
}

impl OpenedBackup {
    pub fn identity(&self) -> &PeerKey {
        &self.payload.identity
    }

    pub fn created_at(&self) -> u64 {
        self.payload.created_at
    }

    pub(crate) fn chat(&self) -> &[FileConversation] {
        self.payload.chat.as_deref().unwrap_or_default()
    }

    /// saved friends and joined-app hosts: who to tell of a recovery, never edges or grants.
    pub(crate) fn witnesses(&self) -> impl Iterator<Item = &PeerKey> {
        let payload = &self.payload;
        (payload.friends.iter().map(|friend| &friend.peer))
            .chain(payload.apps.iter().map(|app| &app.authority))
    }

    /// the saved friends, which come back only as waiting rows.
    pub(crate) fn saved_friends(&self) -> impl Iterator<Item = &PeerKey> {
        self.payload.friends.iter().map(|friend| &friend.peer)
    }

    /// the saved joined apps, which come back only as waiting rows.
    pub(crate) fn saved_apps(&self) -> impl Iterator<Item = crate::peer::JoinedApp> + '_ {
        self.payload.apps.iter().filter_map(|app| {
            Some(crate::peer::JoinedApp {
                authority: app.authority.clone(),
                app: app.app.clone(),
                joined_at: UnixMillis::new(i64::try_from(app.joined_at).ok()?).ok()?,
                title: app.title.clone(),
            })
        })
    }
}

/// opens and validates a file with a recovery string or bare code; contacts nobody.
pub fn open_backup(bytes: &[u8], text: &str) -> Result<OpenedBackup, BackupError> {
    let (code, _hubs) = parse_recovery_string(text)?;
    let (scope, raw) = open_file(bytes, &code)?;
    let invalid = || BackupError::BundleInvalid(BundleInvalid::DatasetInvalid);
    let payload: BackupPayload = serde_json::from_value(raw.clone()).map_err(|_| invalid())?;
    if !payload.valid(scope, &raw) {
        return Err(invalid());
    }
    Ok(OpenedBackup {
        scope,
        payload,
        code,
    })
}

fn derive(identity: &PeerKey, ops: &[DeviceOp]) -> Result<DeviceSet, RestoreRefused> {
    derive_device_set(identity, ops).map_err(|error| match error {
        DeviceOpError::DeviceRulesTooNew { .. } => RestoreRefused::new(
            RestoreRefusal::RulesTooNew,
            "this backup needs a newer version",
        ),
        _ => RestoreRefused::new(
            RestoreRefusal::FileUnreadable,
            "the backup file's device history does not prove its identity",
        ),
    })
}

/// the checks a restore makes before signing anything, so a preview refuses what a restore would.
fn signable(opened: &OpenedBackup) -> Result<(DeviceSet, BackupKeyEntry), RestoreRefused> {
    let payload = &opened.payload;
    let set = derive(&payload.identity, &payload.device_ops)?;
    if set.retired {
        return Err(RestoreRefused::new(
            RestoreRefusal::NoLongerWorks,
            "this account was deleted",
        ));
    }
    let entry = set
        .backup
        .iter()
        .find(|entry| entry.key == payload.backup_key.key)
        .filter(|entry| entry.status != BackupKeyStatus::Removed)
        .cloned()
        .ok_or_else(|| {
            RestoreRefused::new(
                RestoreRefusal::NoLongerWorks,
                "this recovery code no longer works",
            )
        })?;
    Ok((set, entry))
}

/// what a file holds and whether its code can still recover; signs nothing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ZodSchema)]
#[non_exhaustive]
pub struct BackupPreview {
    pub scope: BackupScope,
    pub identity: PeerKey,
    #[serde(rename = "createdAt")]
    pub created_at: u64,
    pub name: String,
    /// true when the file shows this code already set up a device; using it again competes.
    pub used: bool,
    pub friends: u64,
    pub apps: u64,
    pub groups: u64,
    pub threads: u64,
    pub messages: u64,
}

pub fn preview_backup(opened: &OpenedBackup) -> Result<BackupPreview, RestoreRefused> {
    let (_, entry) = signable(opened)?;
    let payload = &opened.payload;
    let chat = opened.chat();
    Ok(BackupPreview {
        scope: opened.scope,
        identity: payload.identity.clone(),
        created_at: payload.created_at,
        name: payload.profile.name.clone(),
        used: entry.status == BackupKeyStatus::Used,
        friends: payload.friends.len() as u64,
        apps: payload.apps.len() as u64,
        groups: payload.groups.as_ref().map_or(0, Vec::len) as u64,
        threads: chat.len() as u64,
        messages: chat.iter().map(|c| c.messages.len() as u64).sum(),
    })
}

/// the file's history plus the signed recovery, admitted as one batch.
#[derive(Debug, Clone)]
#[non_exhaustive]
pub struct Recovered {
    pub identity: PeerKey,
    pub ops: Vec<DeviceOp>,
    pub recovery: DeviceOp,
}

/// the backup key signs one `recover_key` for `fresh` over the file's history. refuses before
/// signing when the history needs newer rules, the identity retired or the backup key was
/// revoked or replaced; a used key may sign again, and after signing the recovery must stand
/// (`already_used` when another recovery wins, the lowest op id). the seed is erased on return.
pub fn recover_from_backup(
    opened: &OpenedBackup,
    fresh: &Ed25519Signer,
    at: UnixMillis,
) -> Result<Recovered, RestoreRefused> {
    let payload = &opened.payload;
    let identity = &payload.identity;
    let (set, _) = signable(opened)?;
    let damaged =
        || RestoreRefused::new(RestoreRefusal::FileUnreadable, "the backup key is damaged");
    let mut seed =
        unwrap_backup_seed(&opened.code, identity, &payload.backup_key).map_err(|_| damaged())?;
    let backup = Ed25519Signer::from_seed(&seed);
    seed.fill(0);
    let recovery = create_recover_key(identity, &backup, NewDevice::Signer(fresh), set.heads, at)
        .map_err(|_| damaged())?;
    drop(backup);
    let mut all = payload.device_ops.clone();
    all.push(recovery.clone());
    let next = derive(identity, &all)?;
    if !next
        .devices
        .iter()
        .any(|entry| &entry.key == fresh.key() && entry.status == DeviceStatus::Active)
    {
        return Err(RestoreRefused::new(
            RestoreRefusal::AlreadyUsed,
            "this recovery code was already used to set up another device, so this device can't use this account",
        ));
    }
    let over = || {
        RestoreRefused::new(
            RestoreRefusal::FileUnreadable,
            "the backup file's device history is over this device's limits",
        )
    };
    let admission =
        admit_device_ops(identity, &[], &all, &DeviceLimits::default()).map_err(|_| over())?;
    if !admission.refused.is_empty() || !admission.invalid.is_empty() {
        return Err(over());
    }
    Ok(Recovered {
        identity: identity.clone(),
        ops: all,
        recovery,
    })
}

/// what an import wrote; conversations that already had messages are skipped whole.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ChatImport {
    pub threads: u64,
    pub messages: u64,
    pub skipped: Vec<String>,
}

fn edit_nonce(id: &str, rev: u32) -> String {
    let text = json!([EDIT_NONCE_DOMAIN, id, rev]).to_string();
    let hash = blake3::hash(text.as_bytes());
    hash.as_bytes()[..16]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn stored(message: &FileMessage) -> StoredChatMessage {
    let mut stored = StoredChatMessage::new(
        &message.id,
        &message.thread_id,
        message.author.clone(),
        i64::try_from(message.sent_at).unwrap_or(i64::MAX),
        &message.text,
    );
    stored.reply = message.reply.as_ref().map(|reply| ChatReply {
        to: reply.to.clone(),
        quote: None,
        state: None,
    });
    stored.edited = message.edited.clone();
    stored.deleted = message.deleted.clone();
    stored
}

/// writes each conversation whose thread is absent or holds no messages (tombstones count), in
/// one transaction; a conversation with history is skipped whole, never merged. repeating an
/// import skips what the first one wrote. reactions are not imported yet.
pub(crate) async fn import_chat(
    store: &dyn SocialStore,
    me: &PeerKey,
    chat: &[FileConversation],
) -> Result<ChatImport, PeerError> {
    let mut result = ChatImport {
        threads: 0,
        messages: 0,
        skipped: Vec::new(),
    };
    let mut tx = store.begin().await?;
    let written = async {
        for conversation in chat {
            let messages: Vec<_> = conversation
                .messages
                .iter()
                .map(|message| {
                    let nonce = message
                        .edited
                        .as_ref()
                        .map(|edited| edit_nonce(&message.id, edited.count));
                    (stored(message), nonce)
                })
                .collect();
            if import_conversation(tx.as_mut(), me, &conversation.thread, &messages).await? {
                result.threads += 1;
                result.messages += messages.len() as u64;
            } else {
                result.skipped.push(conversation.thread.thread_id.clone());
            }
        }
        Ok::<_, PeerError>(())
    }
    .await;
    match written {
        Ok(()) => tx.commit().await?,
        Err(error) => {
            tx.rollback().await;
            return Err(error);
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use serde_json::Value;

    use super::*;
    use crate::{
        devices::{
            create_add_backup_key, create_remove_key, device_op_id, device_op_statement_bytes,
            DeviceOpStatement,
        },
        identity::signing::{base64url_decode, base64url_encode},
        social::{MemorySocialStore, OrderedPage},
    };

    const FILES: &str = include_str!("../../../../fixtures/backup/files.json");
    const RESTORE: &str = include_str!("../../../../fixtures/backup/restore.json");

    struct Keys(BTreeMap<String, Ed25519Signer>, Value);

    impl Keys {
        fn load() -> Self {
            let files: Value = serde_json::from_str(FILES).unwrap();
            let vectors: Value = serde_json::from_str(RESTORE).unwrap();
            let mut keys: BTreeMap<_, _> = vectors["keys"]
                .as_object()
                .unwrap()
                .iter()
                .map(|(name, byte)| {
                    let byte = byte.as_u64().unwrap() as u8;
                    (name.clone(), Ed25519Signer::from_seed(&[byte; 32]))
                })
                .collect();
            let seed = hex(files["arm"]["expected"]["seed"].as_str().unwrap());
            keys.insert("backup".into(), Ed25519Signer::from_seed(&seed));
            Self(keys, files)
        }

        fn signer(&self, name: &str) -> &Ed25519Signer {
            &self.0[name]
        }

        fn name(&self, key: &PeerKey) -> String {
            self.0
                .iter()
                .find(|(_, signer)| signer.key() == key)
                .map(|(name, _)| name.clone())
                .unwrap_or_else(|| key.canonical_text().unwrap())
        }

        fn sealed(&self, scope: &str) -> &Value {
            self.1["seal"]
                .as_array()
                .unwrap()
                .iter()
                .find(|case| case["name"] == scope)
                .unwrap()
        }
    }

    fn hex(text: &str) -> [u8; 32] {
        let bytes: Vec<u8> = (0..text.len())
            .step_by(2)
            .map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap())
            .collect();
        bytes.try_into().unwrap()
    }

    fn mutate(file: &str, steps: Option<&Value>) -> String {
        let mut outer: Value = serde_json::from_str(file).unwrap();
        for step in steps.and_then(Value::as_array).into_iter().flatten() {
            assert_eq!(step["op"], "flip_byte");
            let pointer = step["pointer"].as_str().unwrap();
            let field = outer.pointer_mut(pointer).unwrap();
            let mut bytes = base64url_decode(field.as_str().unwrap()).unwrap();
            bytes[step["index"].as_u64().unwrap() as usize] ^= 0x01;
            *field = Value::String(base64url_encode(&bytes));
        }
        outer.to_string()
    }

    fn signed(statement: Value, by: &Ed25519Signer) -> DeviceOp {
        let statement: DeviceOpStatement = serde_json::from_value(statement).unwrap();
        let bytes = device_op_statement_bytes(&statement).unwrap();
        DeviceOp {
            id: device_op_id(&bytes),
            signature: by.sign(&bytes),
            statement,
            accepted: None,
        }
    }

    fn extend(keys: &Keys, identity: &PeerKey, history: &mut Vec<DeviceOp>, recipes: &Value) {
        let file_heads = derive_device_set(identity, history).unwrap().heads;
        for recipe in recipes.as_array().into_iter().flatten() {
            let deps = if recipe["deps"] == "file" {
                file_heads.clone()
            } else {
                derive_device_set(identity, history).unwrap().heads
            };
            let at = UnixMillis::new(recipe["at"].as_i64().unwrap()).unwrap();
            let by = keys.signer(recipe["by"].as_str().unwrap());
            let key = || keys.signer(recipe["key"].as_str().unwrap());
            let op = match recipe["kind"].as_str().unwrap() {
                "remove_key" => create_remove_key(identity, by, key().key(), deps, at).unwrap(),
                "identity_retired" => signed(
                    json!({
                        "identity": identity, "kind": "identity_retired", "key": identity,
                        "by": by.key(), "deps": deps, "at": at,
                    }),
                    by,
                ),
                "add_backup_key" => {
                    create_add_backup_key(identity, by, NewDevice::Signer(key()), deps, at).unwrap()
                }
                "recover_key" => {
                    create_recover_key(identity, by, NewDevice::Signer(key()), deps, at).unwrap()
                }
                other => panic!("unknown recipe {other}"),
            };
            history.push(op);
        }
    }

    fn wire<T: Serialize>(value: &T) -> String {
        serde_json::to_value(value)
            .unwrap()
            .as_str()
            .unwrap()
            .to_owned()
    }

    fn summary(
        keys: &Keys,
        identity: &PeerKey,
        ops: &[DeviceOp],
    ) -> serde_json::Map<String, Value> {
        let set = derive_device_set(identity, ops).unwrap();
        let devices: serde_json::Map<_, _> = set
            .devices
            .iter()
            .map(|entry| {
                let status = wire(&entry.status);
                let value = match &entry.reason {
                    Some(reason) => format!("{status}/{}", wire(reason)),
                    None => status,
                };
                (keys.name(&entry.key), Value::String(value))
            })
            .collect();
        let backup: serde_json::Map<_, _> = set
            .backup
            .iter()
            .map(|entry| {
                let value = match &entry.recovered {
                    Some(recovered) => format!("used:{}", keys.name(recovered)),
                    None => wire(&entry.status),
                };
                (keys.name(&entry.key), Value::String(value))
            })
            .collect();
        serde_json::Map::from_iter([
            ("devices".to_owned(), Value::Object(devices)),
            ("backup".to_owned(), Value::Object(backup)),
        ])
    }

    #[test]
    fn backup_restore_recover_matches_fixture() {
        let keys = Keys::load();
        let vectors: Value = serde_json::from_str(RESTORE).unwrap();
        let arm_code = keys.1["arm"]["expected"]["code"]
            .as_str()
            .unwrap()
            .to_owned();
        for case in vectors["recover"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let file = keys.sealed(case["file"].as_str().unwrap())["expected"]["file"]
                .as_str()
                .unwrap();
            let bytes = mutate(file, case.get("mutation"));
            let code = case["code"].as_str().unwrap_or(&arm_code);
            let actual = (|| -> Result<Value, RestoreRefused> {
                let mut opened = open_backup(bytes.as_bytes(), code)?;
                let identity = opened.payload.identity.clone();
                let mut history = opened.payload.device_ops.clone();
                extend(&keys, &identity, &mut history, &case["ops"]);
                opened.payload.device_ops = history.clone();
                let Some(recover) = case.get("recover") else {
                    return Ok(Value::Object(summary(&keys, &identity, &history)));
                };
                let fresh = keys.signer(recover["fresh"].as_str().unwrap());
                let at = UnixMillis::new(recover["at"].as_i64().unwrap()).unwrap();
                let recovered = recover_from_backup(&opened, fresh, at)?;
                let mut out = serde_json::Map::new();
                out.insert("op".into(), Value::String(recovered.recovery.id.clone()));
                out.extend(summary(&keys, &identity, &recovered.ops));
                Ok(Value::Object(out))
            })()
            .unwrap_or_else(|refused| json!({ "refusal": refused.refusal }));
            assert_eq!(actual, case["expected"], "{name}");
        }
    }

    #[test]
    fn backup_restore_preview_counts_the_full_file() {
        let keys = Keys::load();
        let file = keys.sealed("full")["expected"]["file"].as_str().unwrap();
        let code = keys.1["arm"]["expected"]["code"].as_str().unwrap();
        let opened = open_backup(file.as_bytes(), code).unwrap();
        let preview = preview_backup(&opened).unwrap();
        assert_eq!(preview.scope, BackupScope::Full);
        assert!(!preview.used);
        assert_eq!((preview.threads, preview.messages), (1, 2));
    }

    #[tokio::test]
    async fn backup_restore_import_matches_fixture() {
        let keys = Keys::load();
        let vectors: Value = serde_json::from_str(RESTORE).unwrap();
        let plaintext = &keys.sealed("full")["plaintext"];
        let chat: Vec<FileConversation> =
            serde_json::from_value(plaintext["chat"].clone()).unwrap();
        for case in vectors["import"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let me = keys
                .signer(case["me"].as_str().unwrap_or("a"))
                .key()
                .clone();
            let store = MemorySocialStore::new(me.clone()).unwrap();
            for local in case["local"].as_array().into_iter().flatten() {
                let thread = local["thread"].as_str().unwrap();
                let record = ThreadRecord {
                    thread_id: thread.to_owned(),
                    members: local["members"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|name| keys.signer(name.as_str().unwrap()).key().clone())
                        .collect(),
                    created_at: 1,
                };
                let messages: Vec<_> = local["messages"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|id| {
                        let id = id.as_str().unwrap();
                        StoredChatMessage::new(id, thread, me.clone(), 5, id)
                    })
                    .collect();
                crate::peer::core::chat::write_chat_history(&store, &record, &messages)
                    .await
                    .unwrap();
            }
            let mut results = Vec::new();
            for _ in 0..case["runs"].as_u64().unwrap_or(1) {
                let result = import_chat(&store, &me, &chat).await.unwrap();
                results.push(serde_json::to_value(result).unwrap());
            }
            let mut held = serde_json::Map::new();
            let mut tx = store.begin().await.unwrap();
            for conversation in &chat {
                let id = &conversation.thread.thread_id;
                let page = OrderedPage::Before {
                    cursor: None,
                    limit: 100,
                };
                let mut ids: Vec<_> = tx
                    .page_ordered("chat_message", id, &page)
                    .await
                    .unwrap()
                    .into_iter()
                    .map(|entry| entry.id)
                    .collect();
                ids.sort();
                held.insert(id.clone(), json!(ids));
            }
            tx.rollback().await;
            let actual = json!({ "results": results, "held": held });
            assert_eq!(actual, case["expected"], "{name}");
        }
    }
}
