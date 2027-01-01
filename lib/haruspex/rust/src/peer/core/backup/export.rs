//! the relay-free `.haruspex-backup` export (docs/haruspex-backup-file-spec.md): one closed
//! payload projected from a single social transaction, fenced by the device history read before
//! and after it, then sealed under a fresh recovery code. nothing is filtered into an apparently
//! complete file: a corrupt live record fails the export, only tombstones are skipped.

use std::{collections::BTreeSet, sync::Arc};

use serde::Serialize;
use serde_json::{json, Map, Value};
use zod_gen_derive::ZodSchema;

use crate::{
    backup::{seal_file, BackupRng, BackupScope, SealedBackupKey},
    devices::{derive_device_set, BackupKeyStatus, DeviceOp, DeviceOpKind, DeviceStatus},
    identity::PeerKey,
    peer::avatar::hash as avatar_hash,
    social::{validate_avatar, PresenceAudience, SocialTransaction, UnixMillis},
};

use super::{
    super::{
        access::joined_apps::{self, JoinedApp},
        chat::{export_messages, list_threads},
        groups::live_groups,
        settings::{load_peers, load_values, KnockAudience, RequestsAnswer},
        Context, PeerError,
    },
    forget, hubs, load, make_code, BackupReason, PeerBackup, PeerBackupError,
};

const MAX_HUBS: usize = 8;

const MAX_OPS: usize = 1024;
const MAX_DEPS: usize = 512;
const MAX_FRIENDS: usize = 5000;
const MAX_APPS: usize = 1000;
const MAX_GROUPS: usize = 256;
const MAX_THREADS: usize = 5000;
const MAX_MESSAGES: usize = 100_000;
const MAX_APP_CHARS: usize = 256;
const MAX_GROUP_ID_CHARS: usize = 128;
/// the device history may move under a long read; give up after this many tries.
const FENCE_TRIES: usize = 3;
const AVATAR_PREFIXES: &[&str] = &[
    "data:image/png;base64,",
    "data:image/jpeg;base64,",
    "data:image/webp;base64,",
];

/// whether the profile picture went into the file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ZodSchema)]
#[non_exhaustive]
pub enum ExportAvatar {
    /// the profile has no picture.
    #[serde(rename = "none")]
    None,
    #[serde(rename = "included")]
    Included,
    /// the picture's bytes were not held here, or not a portable image; the file saves `null`.
    #[serde(rename = "missing")]
    Missing,
}

/// what the file holds, in counts only; safe to show and log.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ZodSchema)]
#[non_exhaustive]
pub struct BackupExportSummary {
    #[serde(rename = "deviceOps")]
    pub device_ops: u64,
    pub friends: u64,
    pub apps: u64,
    pub groups: u64,
    pub threads: u64,
    pub messages: u64,
    pub avatar: ExportAvatar,
}

/// a sealed file and, when this export had to make the first recovery code, its recovery string
/// (shown once and never stored); otherwise `None`.
#[non_exhaustive]
pub struct BackupFile {
    pub bytes: Vec<u8>,
    pub recovery_code: Option<String>,
    pub scope: BackupScope,
    pub summary: BackupExportSummary,
}

impl std::fmt::Debug for BackupFile {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BackupFile")
            .field("bytes", &self.bytes.len())
            .field("scope", &self.scope)
            .field("summary", &self.summary)
            .finish_non_exhaustive()
    }
}

impl PeerBackup<'_> {
    /// builds and seals a backup file without a relay, under the stored recovery code; when no
    /// armed code is stored, makes one first and returns its string once. refuses with
    /// `device_not_active` unless this device is active in a proven, non-retired, non-frozen
    /// identity, and with `snapshot_changed` if the device history kept moving while the file
    /// was read.
    pub async fn export_file(&self, scope: BackupScope) -> Result<BackupFile, PeerBackupError> {
        let ctx = self.ctx();
        let _gate = ctx.backup_gate.lock().await;
        ctx.ensure_hydrated().await?;
        let (stored, _) = load(ctx).await?;
        let set = ctx.device_set(ctx.key()).await.ok().flatten();
        let mut maintenance = stored.maintenance.and_then(|stored| {
            let wrap_key = stored.wrap_key()?;
            let armed = set.as_ref()?.backup.iter().any(|entry| {
                entry.key == stored.backup_key.key && entry.status == BackupKeyStatus::Armed
            });
            armed.then_some((stored.backup_key, wrap_key))
        });
        let mut recovery_code = None;
        if maintenance.is_none() {
            let (text, made) = make_code(ctx).await?;
            recovery_code = Some(text);
            maintenance = Some((made.backup_key.clone(), made.wrap_key));
        }
        let (backup_key, mut wrap_key) = maintenance.expect("made above");
        let relays = hubs(ctx).await.map_err(PeerBackupError::from);
        let result = match relays {
            Ok(relays) => seal(ctx, scope, &backup_key, &wrap_key, relays).await,
            Err(error) => Err(error),
        };
        wrap_key.fill(0);
        match result {
            Ok((bytes, summary, _)) => Ok(BackupFile {
                bytes,
                recovery_code,
                scope,
                summary,
            }),
            Err(error) => {
                // a code nobody saw must not stay current, so the next export makes one it shows.
                if recovery_code.is_some() {
                    forget(ctx, &backup_key.key).await?;
                }
                Err(error)
            }
        }
    }
}

/// seals one snapshot under `wrap_key`; `relays` become the file's `relay_hubs`.
pub(super) async fn seal(
    ctx: &Arc<Context>,
    scope: BackupScope,
    backup_key: &SealedBackupKey,
    wrap_key: &[u8; 32],
    mut relays: Vec<PeerKey>,
) -> Result<(Vec<u8>, BackupExportSummary, String), PeerBackupError> {
    let mut relays: Vec<String> = relays
        .drain(..)
        .map(|relay| key_text(&relay))
        .collect::<Result<_, _>>()?;
    relays.sort();
    relays.dedup();
    if relays.len() > MAX_HUBS {
        relays.truncate(MAX_HUBS);
    }
    for _ in 0..FENCE_TRIES {
        let ops = device_ops(ctx).await?;
        let set = derive_device_set(ctx.key(), &ops).map_err(PeerError::from)?;
        if !set
            .backup
            .iter()
            .any(|entry| entry.key == backup_key.key && entry.status == BackupKeyStatus::Armed)
        {
            return Err(PeerBackupError::refused(
                BackupReason::Failed,
                "the backup key is not armed; make a new recovery code",
            ));
        }
        let (payload, mut summary) = snapshot(ctx, scope).await?;
        let names = device_names(ctx, &ops).await?;
        if op_ids(&device_ops(ctx).await?) != op_ids(&ops) {
            continue;
        }
        summary.device_ops = ops.len() as u64;
        let (profile, avatar) = profile_value(ctx, payload.profile).await?;
        summary.avatar = avatar;
        let mut plaintext = payload.rest;
        plaintext.insert("identity".into(), Value::String(key_text(ctx.key())?));
        plaintext.insert(
            "device_ops".into(),
            serde_json::to_value(&ops).map_err(PeerError::from)?,
        );
        plaintext.insert(
            "backup_key".into(),
            serde_json::to_value(backup_key).map_err(PeerError::from)?,
        );
        plaintext.insert("relay_hubs".into(), json!(relays));
        plaintext.insert("device_names".into(), Value::Array(names));
        plaintext.insert("profile".into(), profile);
        let fingerprint = blake3::hash(
            crate::record::canonical_json(&Value::Object(plaintext.clone()))
                .map_err(PeerError::from)?
                .as_bytes(),
        )
        .to_hex()
        .to_string();
        plaintext.insert(
            "created_at".into(),
            Value::from(ctx.options.clock.now().get()),
        );
        let bytes = seal_file(
            &Value::Object(plaintext),
            scope,
            wrap_key,
            &mut BackupRng::Os,
        )
        .map_err(BackupReason::from)?;
        return Ok((bytes, summary, fingerprint));
    }
    Err(BackupReason::SnapshotChanged.into())
}

/// private device names and icons for keys in the history, sorted by key.
async fn device_names(ctx: &Context, ops: &[DeviceOp]) -> Result<Vec<Value>, PeerError> {
    let keys: BTreeSet<String> = ops
        .iter()
        .map(|op| key_text(&op.statement.key))
        .collect::<Result<_, _>>()?;
    let mut names: Vec<(String, Value)> = ctx
        .read_device_appearances()
        .await?
        .into_iter()
        .filter(|(key, _)| keys.contains(key))
        .filter(|(_, appearance)| appearance.label.is_some() || appearance.icon.is_some())
        .map(|(key, appearance)| {
            let mut value = Map::new();
            value.insert("key".into(), Value::String(key.clone()));
            if let Some(label) = appearance.label {
                value.insert("label".into(), Value::String(label));
            }
            if let Some(icon) = appearance.icon {
                value.insert("icon".into(), serde_json::to_value(icon)?);
            }
            Ok((key, Value::Object(value)))
        })
        .collect::<Result<_, PeerError>>()?;
    names.sort_by(|left, right| left.0.cmp(&right.0));
    Ok(names.into_iter().map(|(_, value)| value).collect())
}

fn op_ids(ops: &[DeviceOp]) -> Vec<&str> {
    ops.iter().map(|op| op.id.as_str()).collect()
}

fn key_text(key: &PeerKey) -> Result<String, PeerError> {
    key.canonical_text()
        .map_err(|_| PeerError::Invalid("key has no canonical text"))
}

fn hex_id(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// the complete own device history, sorted by id, once it proves this device active.
async fn device_ops(ctx: &Context) -> Result<Vec<DeviceOp>, PeerBackupError> {
    let not_active = || PeerBackupError::from(BackupReason::DeviceNotActive);
    let devices = ctx.options.devices.as_ref().ok_or_else(not_active)?;
    let identity = &devices.identity;
    let mut ops = devices.ops.list(identity).await.map_err(PeerError::from)?;
    if ops.is_empty() {
        return Err(not_active());
    }
    if ops.len() > MAX_OPS {
        return Err(PeerError::Invalid("device history too long for a backup file").into());
    }
    let set = derive_device_set(identity, &ops).map_err(PeerError::from)?;
    let signer = ctx.options.signer.key();
    if set.retired
        || !set
            .devices
            .iter()
            .any(|entry| &entry.key == signer && entry.status == DeviceStatus::Active)
    {
        return Err(not_active());
    }
    if !set.rejected.is_empty() || !set.degraded.is_empty() {
        return Err(
            PeerError::Invalid("device history has rejected or degraded operations").into(),
        );
    }
    let mut genesis = 0;
    for op in &ops {
        let statement = &op.statement;
        if &statement.identity != identity
            || !statement.understood()
            || statement.rules.is_some()
            || !hex_id(&op.id)
            || statement.deps.len() > MAX_DEPS
            || !statement.deps.iter().all(|dep| hex_id(dep))
            || !statement.deps.windows(2).all(|pair| pair[0] < pair[1])
            || (op.accepted.is_some() && !statement.kind.accepts())
        {
            return Err(PeerError::Invalid("device history is not portable").into());
        }
        if statement.kind == DeviceOpKind::Genesis {
            genesis += 1;
            if statement.at.get() != 0 || &statement.key != identity {
                return Err(PeerError::Invalid("device history is not portable").into());
            }
        }
    }
    if genesis != 1 {
        return Err(PeerError::Invalid("device history is not portable").into());
    }
    ops.sort_by(|left, right| left.id.cmp(&right.id));
    if ops.windows(2).any(|pair| pair[0].id == pair[1].id) {
        return Err(PeerError::Invalid("device history is not portable").into());
    }
    Ok(ops)
}

struct Snapshot {
    profile: crate::social::ContactProfile,
    /// `settings`, `friends` and, for a full file, `apps`, `groups` and `chat`.
    rest: Map<String, Value>,
}

/// reads every social source in one transaction, so they describe one moment.
async fn snapshot(
    ctx: &Context,
    scope: BackupScope,
) -> Result<(Snapshot, BackupExportSummary), PeerBackupError> {
    let mut tx = ctx.options.store.begin().await.map_err(PeerError::from)?;
    let result = read(ctx, tx.as_mut(), scope).await;
    tx.rollback_checked().await.map_err(PeerError::from)?;
    Ok(result?)
}

async fn read(
    ctx: &Context,
    tx: &mut dyn SocialTransaction,
    scope: BackupScope,
) -> Result<(Snapshot, BackupExportSummary), PeerError> {
    let me = ctx.key();
    let profile = ctx
        .read_own(tx)
        .await?
        .card
        .normalized()
        .ok_or(PeerError::Invalid("own profile is not valid"))?;
    let mut rest = Map::new();
    rest.insert("settings".into(), settings(tx).await?);
    // unresolved waiting rows ride along with the live ones, so a later file keeps them.
    let waiting = super::people::waiting_in(tx).await?;
    let friends = friends(ctx, tx, &waiting.friends).await?;
    let mut summary = BackupExportSummary {
        device_ops: 0,
        friends: friends.len() as u64,
        apps: 0,
        groups: 0,
        threads: 0,
        messages: 0,
        avatar: ExportAvatar::None,
    };
    rest.insert("friends".into(), Value::Array(friends));
    let apps = apps(tx, waiting.apps).await?;
    summary.apps = apps.len() as u64;
    rest.insert("apps".into(), Value::Array(apps));
    if scope == BackupScope::Full {
        let groups = groups(tx, me, ctx.options.clock.now()).await?;
        summary.groups = groups.len() as u64;
        rest.insert("groups".into(), Value::Array(groups));
        let (chat, messages) = chat(tx, me).await?;
        summary.threads = chat.len() as u64;
        summary.messages = messages as u64;
        rest.insert("chat".into(), Value::Array(chat));
    }
    Ok((Snapshot { profile, rest }, summary))
}

/// stored user-valued preferences only; a present value that does not parse is an error.
async fn settings(tx: &mut dyn SocialTransaction) -> Result<Value, PeerError> {
    fn strict<T: serde::de::DeserializeOwned + Serialize>(
        values: &Map<String, Value>,
        key: &str,
    ) -> Result<Option<Value>, PeerError> {
        values
            .get(key)
            .map(|value| {
                serde_json::from_value::<T>(value.clone())
                    .map_err(|_| PeerError::Invalid("unreadable peer setting"))
                    .and_then(|parsed| Ok(serde_json::to_value(parsed)?))
            })
            .transpose()
    }
    let values = load_values(tx).await?;
    let mut out = Map::new();
    for (name, value) in [
        ("presence", strict::<PresenceAudience>(&values, "audience")?),
        ("requests", strict::<RequestsAnswer>(&values, "requests")?),
        ("knocks", strict::<KnockAudience>(&values, "knocks")?),
    ] {
        // the file carries knocks only as `friends` or `off`.
        if name == "knocks"
            && !matches!(
                value.as_ref().and_then(Value::as_str),
                Some("friends" | "off")
            )
        {
            continue;
        }
        if let Some(value) = value {
            out.insert(name.into(), value);
        }
    }
    Ok(Value::Object(out))
}

/// live resolved accepted/allowed edges, one per peer, then waiting rows, sorted by peer.
async fn friends(
    ctx: &Context,
    tx: &mut dyn SocialTransaction,
    waiting: &[PeerKey],
) -> Result<Vec<Value>, PeerError> {
    use crate::friend::FriendStatus;
    let me = ctx.key();
    let peers = load_peers(tx).await?;
    let snapshot = tx.load(&ctx.scope(peers.iter())).await?;
    let mut friends = std::collections::BTreeMap::new();
    for edge in snapshot.edges {
        if edge.deleted_at.is_some()
            || !matches!(edge.status, FriendStatus::Accepted | FriendStatus::Allowed)
        {
            continue;
        }
        let Some(peer) = edge.peer_key.filter(|peer| peer != me) else {
            continue;
        };
        let text = key_text(&peer)?;
        if friends
            .insert(text.clone(), json!({ "peer": text, "status": edge.status }))
            .is_some()
        {
            return Err(PeerError::Invalid("two live edges for one friend"));
        }
    }
    for peer in waiting.iter().filter(|peer| *peer != me) {
        let text = key_text(peer)?;
        friends
            .entry(text.clone())
            .or_insert_with(|| json!({ "peer": text, "status": "accepted" }));
    }
    if friends.len() > MAX_FRIENDS {
        return Err(PeerError::Invalid("too many friends for a backup file"));
    }
    Ok(friends.into_values().collect())
}

async fn apps(
    tx: &mut dyn SocialTransaction,
    waiting: Vec<JoinedApp>,
) -> Result<Vec<Value>, PeerError> {
    let mut apps = std::collections::BTreeMap::new();
    for app in joined_apps::list_in(tx).await? {
        let chars = |text: &str| (1..=MAX_APP_CHARS).contains(&text.chars().count());
        if !chars(&app.app) || app.title.as_deref().is_some_and(|title| !chars(title)) {
            return Err(PeerError::Invalid("joined app is not portable"));
        }
        let key = (key_text(&app.authority)?, app.app.clone());
        if apps.insert(key, serde_json::to_value(&app)?).is_some() {
            return Err(PeerError::Invalid("two joined apps with one key"));
        }
    }
    for app in waiting {
        let key = (key_text(&app.authority)?, app.app.clone());
        if let std::collections::btree_map::Entry::Vacant(entry) = apps.entry(key) {
            entry.insert(serde_json::to_value(&app)?);
        }
    }
    if apps.len() > MAX_APPS {
        return Err(PeerError::Invalid("too many joined apps for a backup file"));
    }
    Ok(apps.into_values().collect())
}

/// owned groups with their roster, then joined ones; unique and sorted by (owner, id).
async fn groups(
    tx: &mut dyn SocialTransaction,
    me: &PeerKey,
    now: UnixMillis,
) -> Result<Vec<Value>, PeerError> {
    fn card(card: &crate::protocol::GroupCard) -> Result<Value, PeerError> {
        let mut value = serde_json::to_value(card)?;
        if let Some(fields) = value.as_object_mut() {
            fields.remove("avatar");
        }
        Ok(value)
    }
    let (owned, joined) = live_groups(tx, now).await?;
    let me_text = key_text(me)?;
    let mut groups = std::collections::BTreeMap::new();
    let mut check = |owner: String, id: &str, value: Value| {
        if id.is_empty() || id.chars().count() > MAX_GROUP_ID_CHARS {
            return Err(PeerError::Invalid("group is not portable"));
        }
        match groups.insert((owner, id.to_owned()), value) {
            Some(_) => Err(PeerError::Invalid("two groups with one key")),
            None => Ok(()),
        }
    };
    for group in owned {
        let members = group
            .members
            .iter()
            .map(key_text)
            .collect::<Result<BTreeSet<_>, _>>()?;
        if members.len() != group.members.len() {
            return Err(PeerError::Invalid("group roster repeats a member"));
        }
        check(
            me_text.clone(),
            &group.group_id,
            json!({
                "id": group.group_id,
                "owner": me_text,
                "relationship": "owned",
                "card": card(&group.card)?,
                "members": members,
            }),
        )?;
    }
    for group in joined {
        let owner = key_text(&group.owner)?;
        if owner == me_text {
            return Err(PeerError::Invalid(
                "joined group names this identity as owner",
            ));
        }
        check(
            owner.clone(),
            &group.group_id,
            json!({
                "id": group.group_id,
                "owner": owner,
                "relationship": "joined",
                "card": card(&group.card)?,
            }),
        )?;
    }
    if groups.len() > MAX_GROUPS {
        return Err(PeerError::Invalid("too many groups for a backup file"));
    }
    Ok(groups.into_values().collect())
}

/// own live threads by id, each with every stored message oldest first.
async fn chat(
    tx: &mut dyn SocialTransaction,
    me: &PeerKey,
) -> Result<(Vec<Value>, usize), PeerError> {
    let mut threads = list_threads(tx, me).await?;
    if threads.len() > MAX_THREADS {
        return Err(PeerError::Invalid(
            "too many chat threads for a backup file",
        ));
    }
    threads.sort_by(|left, right| left.thread_id.cmp(&right.thread_id));
    if threads
        .windows(2)
        .any(|pair| pair[0].thread_id == pair[1].thread_id)
    {
        return Err(PeerError::Invalid("two chat threads with one id"));
    }
    let mut budget = MAX_MESSAGES;
    let mut chat = Vec::with_capacity(threads.len());
    for thread in threads {
        let distinct = thread
            .members
            .iter()
            .collect::<std::collections::HashSet<_>>();
        if !thread.members.contains(me) || distinct.len() != thread.members.len() {
            return Err(PeerError::Invalid("chat thread roster is not portable"));
        }
        let messages = export_messages(tx, &thread.thread_id, &mut budget).await?;
        chat.push(json!({
            "thread": thread,
            "messages": messages,
        }));
    }
    Ok((chat, MAX_MESSAGES - budget))
}

/// the profile with its picture from the local avatar store, checked against its hash; a
/// picture that is not held here, or not a portable image, saves `null`.
async fn profile_value(
    ctx: &Context,
    profile: crate::social::ContactProfile,
) -> Result<(Value, ExportAvatar), PeerError> {
    let (avatar, status) = match profile.avatar.as_deref() {
        None => (Value::Null, ExportAvatar::None),
        Some(reference) => match ctx.options.avatar_store.get(reference).await? {
            Some(data)
                if avatar_hash(&data) == reference
                    && validate_avatar(&data).is_ok()
                    && AVATAR_PREFIXES
                        .iter()
                        .any(|prefix| data.starts_with(prefix)) =>
            {
                (
                    json!({ "hash": reference, "data": data }),
                    ExportAvatar::Included,
                )
            }
            _ => (Value::Null, ExportAvatar::Missing),
        },
    };
    Ok((
        json!({
            "name": profile.name,
            "bio": profile.bio.filter(|bio| !bio.is_empty()),
            "accent": profile.accent,
            "avatar": avatar,
        }),
        status,
    ))
}
