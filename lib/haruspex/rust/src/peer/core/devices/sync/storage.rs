use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{de::DeserializeOwned, Serialize};
use serde_json::{json, Value};

use crate::{
    identity::PeerKey,
    record::RecordLimits,
    social::{
        DeltaOperation, OpaqueSocialRecord, OrderedCursor, RecordId, SocialDelta, SocialRecord,
        SocialTransaction, UnixMillis,
    },
    sync::{
        hlc::{encode_hlc, parse_hlc, receive, tick, Hlc},
        labels,
        merge::{merge_record, MergeResult, SyncRecord},
        messages::{
            opaque_sync_kind, SkewItem, SyncKind, BACKUP_MAINTENANCE_KIND, DEVICE_APPEARANCE,
            GROUP_KIND, JOINED_APP_KIND, MEMBERSHIP_KIND,
        },
        notices::{decide_notices, SyncNotice},
    },
};

use super::{records, Context, DeviceAppearance, PeerError};
use crate::peer::core::{
    access::joined_apps, chat::pair_thread, profile::OWN_PROFILE_KIND, settings, State,
};
use crate::social::MAX_UNIX_MILLIS;

const MARKS: &str = "peer_core_sync_rows";
const NOTICES: &str = "sync_notices";
const CLOCK: &str = "sync_clock";
const SETTINGS: &str = "peer_settings";
const ACTIVITY: &str = "device_activity";
const CHAT_READ: &str = "chat_read";
const CHAT_MUTE: &str = "chat_mute";
const CHAT_CLEAR: &str = "chat_clear";
const IGNORED: &str = "ignored_identity";
const INBOX_STATE: &str = "inbox_entry_state";
/// stored rows that sync whole; their clocks live in `MARKS`, bound to the local revision.
const OPAQUE_KINDS: [&str; 4] = [
    JOINED_APP_KIND,
    MEMBERSHIP_KIND,
    GROUP_KIND,
    BACKUP_MAINTENANCE_KIND,
];
const NOTICE_TTL: u64 = 7 * 86_400_000;

async fn load<T: DeserializeOwned>(
    tx: &mut dyn SocialTransaction,
    kind: &str,
) -> Result<Option<T>, PeerError> {
    let id = RecordId::new(kind).map_err(PeerError::Invalid)?;
    tx.load_opaque(kind, &id, RecordLimits::DEFAULT)
        .await?
        .map(|row| serde_json::from_value(row.value).map_err(PeerError::from))
        .transpose()
}

async fn save(
    tx: &mut dyn SocialTransaction,
    kind: &str,
    id: &str,
    now: UnixMillis,
    value: &impl Serialize,
) -> Result<(), PeerError> {
    settings::put(
        tx,
        kind,
        &RecordId::new(id).map_err(PeerError::Invalid)?,
        now,
        serde_json::to_value(value)?,
    )
    .await
}

async fn rows(tx: &mut dyn SocialTransaction) -> Result<HashMap<String, SyncRecord>, PeerError> {
    let mut rows = HashMap::new();
    let mut opaque_marks = HashMap::new();
    let prefixes = OPAQUE_KINDS.map(|kind| format!("[\"{kind}\","));
    for row in tx.list_opaque(MARKS, RecordLimits::DEFAULT).await? {
        let id = row.id.into_string();
        if prefixes.iter().any(|prefix| id.starts_with(prefix)) {
            opaque_marks.insert(id, row.value);
        } else {
            rows.insert(id, serde_json::from_value(row.value)?);
        }
    }
    for kind in OPAQUE_KINDS {
        for row in tx.list_opaque(kind, RecordLimits::DEFAULT).await? {
            if row.v != joined_apps::VERSION {
                continue;
            }
            let mut projected = records::project_opaque(&row)?;
            let key = records::key(&projected)?;
            if let Some(mark) = opaque_marks.remove(&key) {
                let (revision, stamp): (u64, String) = serde_json::from_value(mark)?;
                if revision == row.revision {
                    projected.record.envelope.origin = Some(
                        parse_hlc(&stamp)
                            .ok_or(PeerError::Invalid("invalid synced row stamp"))?
                            .2,
                    );
                    projected.record.envelope.hlc = stamp;
                }
            }
            rows.insert(key, projected);
        }
    }
    for row in ignored_rows(tx).await? {
        rows.insert(records::key(&row)?, row);
    }
    for row in inbox_state_rows(tx).await? {
        rows.insert(records::key(&row)?, row);
    }
    Ok(rows)
}

async fn row_save(
    tx: &mut dyn SocialTransaction,
    row: &SyncRecord,
    now: UnixMillis,
) -> Result<(), PeerError> {
    if opaque_sync_kind(&row.kind) {
        let env = &row.record.envelope;
        // the existing stored row owns the value and deletion; keep only its clock here.
        save(tx, MARKS, &records::key(row)?, now, &(env.rev, &env.hlc)).await
    } else if matches!(row.kind.as_str(), IGNORED | INBOX_STATE) {
        save(tx, &row.kind, &row.record.envelope.id, now, row).await
    } else {
        save(tx, MARKS, &records::key(row)?, now, row).await
    }
}

fn parse_inbox_row(row: crate::social::OpaqueSocialRecord) -> Option<SyncRecord> {
    if row.deleted_at.is_some() {
        return None;
    }
    records::parse(row.value, crate::sync::messages::DEVICE_SYNC_VERSION)
        .filter(|parsed| parsed.kind == INBOX_STATE && parsed.record.envelope.id == row.id.as_str())
}

async fn inbox_state_rows(tx: &mut dyn SocialTransaction) -> Result<Vec<SyncRecord>, PeerError> {
    Ok(tx
        .list_opaque(INBOX_STATE, RecordLimits::DEFAULT)
        .await?
        .into_iter()
        .filter_map(parse_inbox_row)
        .collect())
}

type EntryStatus = crate::inbox::read_model::EntryStatus;

impl Context {
    pub(in crate::peer::core) async fn write_notification_policy(
        &self,
        policy: crate::inbox::read_model::NotificationPolicy,
    ) -> Result<(), PeerError> {
        self.write_synced_setting("notification_policy", serde_json::to_value(policy)?)
            .await
    }

    pub(in crate::peer::core) async fn write_synced_setting(
        &self,
        field: &str,
        value: Value,
    ) -> Result<(), PeerError> {
        self.update_synced_setting(field, |_| Ok(value)).await
    }

    pub(in crate::peer::core) async fn update_synced_setting(
        &self,
        field: &str,
        update: impl FnOnce(Option<&Value>) -> Result<Value, PeerError>,
    ) -> Result<(), PeerError> {
        let now = self.options.clock.now();
        let mut tx = self.options.store.begin().await?;
        let result = async {
            let mut values = settings::load_values(tx.as_mut()).await?;
            let value = update(values.get(field))?;
            let base = records::empty(SETTINGS, SETTINGS, now.get())?;
            let key = RecordId::new(records::key(&base)?).map_err(PeerError::Invalid)?;
            let old: SyncRecord = tx
                .load_opaque(MARKS, &key, RecordLimits::DEFAULT)
                .await?
                .map(|row| serde_json::from_value(row.value))
                .transpose()?
                .unwrap_or(base);
            let mut next = old.clone();
            next.record.fields.insert(field.to_owned(), value.clone());
            let mut clock = sync_clock(tx.as_mut(), self.options.signer.key()).await?;
            let changed = update_fields(&mut clock, &old, &mut next, now)?;
            if changed {
                row_save(tx.as_mut(), &next, now).await?;
                save(tx.as_mut(), CLOCK, CLOCK, now, &encode_hlc(&clock)).await?;
            }
            if values.get(field) != Some(&value) {
                values.insert(field.to_owned(), value);
                settings::put_values(tx.as_mut(), now, values).await?;
            }
            Ok::<_, PeerError>(changed.then_some(next))
        }
        .await;
        match result {
            Ok(row) => {
                tx.commit().await?;
                self.queue_sync(row.into_iter().collect());
                Ok(())
            }
            Err(error) => {
                tx.rollback().await;
                Err(error)
            }
        }
    }

    pub(in crate::peer::core) async fn inbox_states(
        &self,
    ) -> Result<HashMap<String, EntryStatus>, PeerError> {
        let mut tx = self.options.store.begin().await?;
        let rows = inbox_state_rows(tx.as_mut()).await;
        tx.rollback().await;
        Ok(rows?
            .into_iter()
            .filter_map(|row| Some((row.record.envelope.id.clone(), records::entry_status(&row)?)))
            .collect())
    }

    pub(in crate::peer::core) async fn write_inbox_states(
        &self,
        changes: Vec<(String, EntryStatus, Option<String>)>,
    ) -> Result<Vec<SyncRecord>, PeerError> {
        if changes.is_empty() {
            return Ok(Vec::new());
        }
        let now = self.options.clock.now();
        let mut tx = self.options.store.begin().await?;
        let result = async {
            let mut clock = sync_clock(tx.as_mut(), self.options.signer.key()).await?;
            let mut written = Vec::new();
            for (id, status, expected) in changes {
                if !records::valid_inbox_id(&id) || !status.valid() {
                    return Err(PeerError::Invalid("invalid inbox state"));
                }
                let key = RecordId::new(&id).map_err(PeerError::Invalid)?;
                let current = tx
                    .load_opaque(INBOX_STATE, &key, RecordLimits::DEFAULT)
                    .await?
                    .and_then(parse_inbox_row);
                if expected.as_ref().is_some_and(|stamp| {
                    current
                        .as_ref()
                        .is_none_or(|row| &row.record.envelope.hlc != stamp)
                }) {
                    continue;
                }
                let mut row = match current {
                    Some(mut row) => {
                        row.record.envelope.rev = row.record.envelope.rev.saturating_add(1);
                        row
                    }
                    None => records::empty(INBOX_STATE, &id, now.get())?,
                };
                row.record.fields.remove("resolution");
                row.record
                    .fields
                    .extend(serde_json::from_value::<BTreeMap<String, Value>>(
                        serde_json::to_value(status)?,
                    )?);
                stamped(&mut clock, &mut row, now)?;
                row_save(tx.as_mut(), &row, now).await?;
                written.push(row);
            }
            if !written.is_empty() {
                save(tx.as_mut(), CLOCK, CLOCK, now, &encode_hlc(&clock)).await?;
            }
            Ok::<_, PeerError>(written)
        }
        .await;
        match result {
            Ok(rows) => {
                tx.commit().await?;
                if !rows.is_empty() {
                    self.queue_sync(rows.clone());
                    self.changed();
                }
                Ok(rows)
            }
            Err(error) => {
                tx.rollback().await;
                Err(error)
            }
        }
    }
}

async fn ignored_rows(tx: &mut dyn SocialTransaction) -> Result<Vec<SyncRecord>, PeerError> {
    Ok(tx
        .list_opaque(IGNORED, RecordLimits::DEFAULT)
        .await?
        .into_iter()
        .filter_map(|row| parse_ignored(row.id.as_str(), row.value))
        .collect())
}

fn parse_ignored(id: &str, value: Value) -> Option<SyncRecord> {
    records::parse(value, crate::sync::messages::DEVICE_SYNC_VERSION)
        .filter(|row| row.kind == IGNORED && row.record.envelope.id == id)
}

async fn ignored_row(
    tx: &mut dyn SocialTransaction,
    id: &RecordId,
) -> Result<Option<SyncRecord>, PeerError> {
    Ok(tx
        .load_opaque(IGNORED, id, RecordLimits::DEFAULT)
        .await?
        .and_then(|row| parse_ignored(id.as_str(), row.value)))
}

pub(in crate::peer::core) async fn ignored_since(
    tx: &mut dyn SocialTransaction,
    requester: &PeerKey,
    since: i64,
) -> Result<bool, PeerError> {
    let id = requester_id(requester)?;
    Ok(ignored_row(tx, &id).await?.is_some_and(|row| {
        let envelope = row.record.envelope;
        !envelope.is_deleted() && envelope.updated_at > since
    }))
}

fn requester_id(requester: &PeerKey) -> Result<RecordId, PeerError> {
    let key = requester
        .canonical_text()
        .map_err(|_| PeerError::Invalid("invalid requester key"))?;
    RecordId::new(key).map_err(PeerError::Invalid)
}

/// the held backup maintenance record's value, when one is held and sound.
#[cfg(feature = "backup")]
pub(crate) async fn backup_maintenance(
    tx: &mut dyn SocialTransaction,
) -> Result<Option<Value>, PeerError> {
    let id = RecordId::new(BACKUP_MAINTENANCE_KIND).map_err(PeerError::Invalid)?;
    Ok(tx
        .load_opaque(BACKUP_MAINTENANCE_KIND, &id, RecordLimits::DEFAULT)
        .await?
        .filter(|row| {
            row.deleted_at.is_none()
                && row.v == joined_apps::VERSION
                && records::valid_backup_maintenance(&row.value)
        })
        .map(|row| row.value))
}

/// writes this device's backup maintenance value through the record's merge, so a sibling's
/// higher generation or sticky revocation is never overwritten; the next capture stamps it.
/// true when the held record changed.
#[cfg(feature = "backup")]
pub(crate) async fn write_backup_maintenance(
    tx: &mut dyn SocialTransaction,
    value: Value,
    now: UnixMillis,
) -> Result<bool, PeerError> {
    if !records::valid_backup_maintenance(&value) || !RecordLimits::DEFAULT.contains(&value) {
        return Err(PeerError::Invalid("invalid backup maintenance record"));
    }
    let id = RecordId::new(BACKUP_MAINTENANCE_KIND).map_err(PeerError::Invalid)?;
    let held = tx
        .load_opaque(BACKUP_MAINTENANCE_KIND, &id, RecordLimits::DEFAULT)
        .await?;
    let sound = held.as_ref().filter(|row| {
        row.deleted_at.is_none()
            && row.v == joined_apps::VERSION
            && records::valid_backup_maintenance(&row.value)
    });
    let next = match sound {
        Some(row) => {
            let (_, merged) =
                crate::sync::merge::merge_backup_maintenance(&row.value, &value, true);
            if merged == row.value {
                return Ok(false);
            }
            merged
        }
        None => value,
    };
    let row = OpaqueSocialRecord::new(
        BACKUP_MAINTENANCE_KIND.to_owned(),
        id.clone(),
        held.as_ref().map_or(0, |row| row.revision + 1),
        now.get(),
        None,
        joined_apps::VERSION,
        next,
    )
    .map_err(PeerError::Invalid)?;
    tx.compare_exchange_opaque(
        BACKUP_MAINTENANCE_KIND,
        &id,
        held.map(|row| row.revision),
        row,
        RecordLimits::DEFAULT,
    )
    .await?;
    Ok(true)
}

pub(crate) async fn write_ignored_identity(
    tx: &mut dyn SocialTransaction,
    requester: &PeerKey,
    device: &PeerKey,
    now: UnixMillis,
) -> Result<SyncRecord, PeerError> {
    let id = requester_id(requester)?;
    let mut next = match ignored_row(tx, &id).await? {
        Some(mut held) => {
            let envelope = &mut held.record.envelope;
            envelope.rev = (envelope.rev + 1).min(MAX_UNIX_MILLIS as u64);
            envelope.updated_at = now.get();
            envelope.deleted_at = None;
            held
        }
        None => records::empty(IGNORED, id.as_str(), now.get())?,
    };
    let mut clock = sync_clock(tx, device).await?;
    stamped(&mut clock, &mut next, now)?;
    row_save(tx, &next, now).await?;
    save(tx, CLOCK, CLOCK, now, &encode_hlc(&clock)).await?;
    Ok(next)
}

/// moves a thread's read marker forward in `tx`; `None` when the held marker is already as far.
pub(crate) async fn write_chat_read(
    tx: &mut dyn SocialTransaction,
    device: &PeerKey,
    thread: &str,
    up_to: &OrderedCursor,
    now: UnixMillis,
) -> Result<Option<SyncRecord>, PeerError> {
    let mut row = records::empty(CHAT_READ, thread, now.get())?;
    row.record.fields = BTreeMap::from([("upTo".to_owned(), json!(up_to))]);
    let id = RecordId::new(records::key(&row)?).map_err(PeerError::Invalid)?;
    if let Some(old) = tx.load_opaque(MARKS, &id, RecordLimits::DEFAULT).await? {
        let old: SyncRecord = serde_json::from_value(old.value)?;
        let held = old.record.fields.get("upTo").and_then(records::chat_marker);
        if held.is_some_and(|held| (held.at, &held.id) >= (up_to.at, &up_to.id)) {
            return Ok(None);
        }
        row.record.envelope.rev = old.record.envelope.rev + 1;
    }
    let mut clock = sync_clock(tx, device).await?;
    stamped(&mut clock, &mut row, now)?;
    row_save(tx, &row, now).await?;
    save(tx, CLOCK, CLOCK, now, &encode_hlc(&clock)).await?;
    Ok(Some(row))
}

async fn notices(
    tx: &mut dyn SocialTransaction,
    now: UnixMillis,
) -> Result<Vec<SyncNotice>, PeerError> {
    let mut list: Vec<SyncNotice> = load(tx, NOTICES).await?.unwrap_or_default();
    list.retain(|row| (now.get() as u64).saturating_sub(row.at) < NOTICE_TTL);
    Ok(list)
}

fn stamped(clock: &mut Hlc, row: &mut SyncRecord, now: UnixMillis) -> Result<(), PeerError> {
    *clock = tick(clock, now.get() as u64).ok_or(PeerError::Invalid("invalid sync clock"))?;
    row.record.envelope.hlc = encode_hlc(clock).ok_or(PeerError::Invalid("invalid sync stamp"))?;
    row.record.envelope.origin = Some(clock.2.clone());
    if row.kind != IGNORED && !opaque_sync_kind(&row.kind) {
        row.record.envelope.updated_at = now.get();
    }
    Ok(())
}

fn update_fields(
    clock: &mut Hlc,
    old: &SyncRecord,
    next: &mut SyncRecord,
    now: UnixMillis,
) -> Result<bool, PeerError> {
    let changed = next
        .record
        .fields
        .iter()
        .filter(|(key, value)| old.record.fields.get(*key) != Some(*value))
        .map(|(key, _)| key.clone())
        .collect::<Vec<_>>();
    if changed.is_empty() {
        return Ok(false);
    }
    next.record.envelope.rev = old.record.envelope.rev + 1;
    next.record.field_hlc.clone_from(&old.record.field_hlc);
    stamped(clock, next, now)?;
    for key in changed {
        next.record
            .field_hlc
            .insert(key, next.record.envelope.hlc.clone());
    }
    Ok(true)
}

async fn sync_clock(tx: &mut dyn SocialTransaction, device: &PeerKey) -> Result<Hlc, PeerError> {
    let device = device
        .canonical_text()
        .map_err(|_| PeerError::Invalid("invalid device key"))?;
    Ok(load::<String>(tx, CLOCK)
        .await?
        .and_then(|stamp| parse_hlc(&stamp))
        .filter(|stamp| stamp.2 == device)
        .unwrap_or((0, 0, device)))
}

impl Context {
    pub(in crate::peer::core) async fn prune_ignored(
        &self,
        tx: &mut dyn SocialTransaction,
        since: i64,
        now: UnixMillis,
    ) -> Result<Vec<SyncRecord>, PeerError> {
        let mut clock = sync_clock(tx, self.options.signer.key()).await?;
        let mut expired = Vec::new();
        for mut row in ignored_rows(tx).await? {
            let envelope = &mut row.record.envelope;
            if envelope.is_deleted() || envelope.updated_at > since {
                continue;
            }
            envelope.rev = (envelope.rev + 1).min(MAX_UNIX_MILLIS as u64);
            envelope.deleted_at = Some(now.get());
            stamped(&mut clock, &mut row, now)?;
            row_save(tx, &row, now).await?;
            expired.push(row);
        }
        if !expired.is_empty() {
            save(tx, CLOCK, CLOCK, now, &encode_hlc(&clock)).await?;
        }
        Ok(expired)
    }

    async fn social_sync_rows(
        &self,
        tx: &mut dyn SocialTransaction,
        state: &State,
    ) -> Result<HashMap<String, SocialRecord>, PeerError> {
        let snapshot = tx.load(&self.scope(state.known.iter())).await?;
        snapshot
            .edges
            .into_iter()
            .filter(|edge| edge.peer_key.is_some())
            .map(SocialRecord::FriendEdge)
            .chain(
                snapshot
                    .pending_requests
                    .into_iter()
                    .map(SocialRecord::PendingRequest),
            )
            .chain(
                snapshot
                    .outbound_requests
                    .into_iter()
                    .map(SocialRecord::OutboundRequest),
            )
            .map(|row| {
                Ok((
                    serde_json::to_string(&[row.kind().as_str(), row.id()])?,
                    row,
                ))
            })
            .collect()
    }

    pub(super) async fn capture_sync(&self) -> Result<Vec<SyncRecord>, PeerError> {
        self.ensure_hydrated().await?;
        let state = self.state.lock().await;
        self.capture_sync_locked(&state).await
    }

    pub(in crate::peer::core) async fn stamp_joined_app(
        &self,
        tx: &mut dyn SocialTransaction,
        previous: Option<&OpaqueSocialRecord>,
        local: &OpaqueSocialRecord,
        now: UnixMillis,
    ) -> Result<SyncRecord, PeerError> {
        let mut row = records::project_opaque(local)?;
        let mut clock = sync_clock(tx, self.options.signer.key()).await?;
        if let Some(previous) = previous {
            // a legacy copy at the same wall time can already exist on a sibling.
            let floor = (
                previous.updated_at as u64,
                u64::from(previous.deleted_at.is_some()),
            );
            if floor > (clock.0, clock.1) {
                (clock.0, clock.1) = floor;
            }
        }
        stamped(&mut clock, &mut row, now)?;
        row_save(tx, &row, now).await?;
        save(tx, CLOCK, CLOCK, now, &encode_hlc(&clock)).await?;
        Ok(row)
    }

    pub(super) async fn capture_sync_locked(
        &self,
        state: &State,
    ) -> Result<Vec<SyncRecord>, PeerError> {
        let mut tx = self.options.store.begin().await?;
        let now = self.options.clock.now();
        let result = async {
            let held = rows(tx.as_mut()).await?;
            let mut clock = sync_clock(tx.as_mut(), self.options.signer.key()).await?;
            let before = clock.clone();
            let mut dirty = false;
            let mut changed = Vec::new();
            for mut row in held
                .values()
                .filter(|row| opaque_sync_kind(&row.kind) && row.record.envelope.hlc.is_empty())
                .cloned()
            {
                // a pre-sync write must not become newer just because this device first synced late.
                let key = RecordId::new(records::key(&row)?).map_err(PeerError::Invalid)?;
                let env = &mut row.record.envelope;
                let mut stamp = (
                    env.updated_at as u64,
                    u64::from(env.is_deleted()),
                    clock.2.clone(),
                );
                if let Some(last) = tx.load_opaque(MARKS, &key, RecordLimits::DEFAULT).await? {
                    // an edit made while sync was disabled still supersedes its last shared write.
                    let (revision, hlc): (u64, String) = serde_json::from_value(last.value)?;
                    let previous =
                        parse_hlc(&hlc).ok_or(PeerError::Invalid("invalid synced row stamp"))?;
                    if revision < env.rev && stamp <= previous {
                        stamp = tick(&(previous.0, previous.1, stamp.2), stamp.0)
                            .ok_or(PeerError::Invalid("invalid sync clock"))?;
                    }
                }
                env.hlc =
                    encode_hlc(&stamp).ok_or(PeerError::Invalid("invalid synced row stamp"))?;
                env.origin = Some(stamp.2.clone());
                if stamp > clock {
                    clock = receive(&clock, &stamp, now.get() as u64)
                        .ok_or(PeerError::Invalid("invalid sync clock"))?;
                }
                changed.push(row);
            }
            let mut settings_row = records::empty(SETTINGS, SETTINGS, now.get())?;
            let settings_key = records::key(&settings_row)?;
            let local_settings = settings::load_values(tx.as_mut()).await?;
            let mut settings = held
                .get(&settings_key)
                .map(|row| row.record.fields.clone())
                .unwrap_or_default();
            settings.remove("reachability");
            settings.insert(
                "audience".to_owned(),
                json!(super::audience_text(
                    local_settings
                        .get("audience")
                        .map(crate::social::parse_presence_audience)
                        .unwrap_or(self.options.initial_audience)
                )),
            );
            if let Some(requests) = local_settings
                .get("requests")
                .cloned()
                .map(serde_json::from_value::<settings::RequestsAnswer>)
                .transpose()?
            {
                settings.insert("requests".to_owned(), json!(requests.as_str()));
            }
            if let Some(knocks) = local_settings
                .get("knocks")
                .and_then(settings::knock_audience)
            {
                settings.insert("knocks".to_owned(), json!(knocks));
            }
            settings_row.record.fields = settings;
            let mut profile: BTreeMap<String, Value> =
                serde_json::from_value(serde_json::to_value(self.read_own(tx.as_mut()).await?)?)?;
            // once a status was synced, its clear goes out as null so siblings clear theirs too.
            let profile_key = records::key(&records::empty(
                OWN_PROFILE_KIND,
                OWN_PROFILE_KIND,
                now.get(),
            )?)?;
            if held
                .get(&profile_key)
                .is_some_and(|row| row.record.fields.contains_key("status"))
            {
                profile.entry("status".to_owned()).or_insert(json!(null));
            }
            for (kind, fields) in [
                (OWN_PROFILE_KIND, profile),
                (SETTINGS, settings_row.record.fields),
            ] {
                let mut row = records::empty(kind, kind, now.get())?;
                row.record.fields = fields;
                let key = records::key(&row)?;
                match held.get(&key) {
                    Some(old) if update_fields(&mut clock, old, &mut row, now)? => {
                        changed.push(row)
                    }
                    Some(_) => {}
                    None => {
                        row_save(tx.as_mut(), &row, now).await?;
                        dirty = true;
                    }
                }
            }
            for (key, social) in self.social_sync_rows(tx.as_mut(), state).await? {
                let Some(mut row) = records::project(&social)? else {
                    continue;
                };
                let old = held.get(&key);
                if let (Some(old), "friend_edge") = (old, row.kind.as_str()) {
                    for field in labels::CLOCK_FIELDS {
                        if let Some(clock) = old.record.fields.get(field) {
                            row.record.fields.insert(field.to_owned(), clock.clone());
                        }
                    }
                }
                if old.is_some_and(|old| {
                    old.record.fields == row.record.fields
                        && old.record.envelope.deleted_at == row.record.envelope.deleted_at
                }) {
                    continue;
                }
                if old.is_some() || row.record.envelope.updated_at != 0 {
                    stamped(&mut clock, &mut row, now)?;
                    if row.kind == "friend_edge" {
                        labels::stamp(old.map(|old| &old.record), &mut row.record);
                    }
                    changed.push(row);
                } else {
                    row_save(tx.as_mut(), &row, now).await?;
                    dirty = true;
                }
            }
            for row in &changed {
                row_save(tx.as_mut(), row, now).await?;
            }
            if before != clock {
                save(tx.as_mut(), CLOCK, CLOCK, now, &encode_hlc(&clock)).await?;
            }
            Ok::<_, PeerError>((changed, dirty))
        }
        .await;
        match result {
            Ok((changed, dirty)) if dirty || !changed.is_empty() => {
                tx.commit().await?;
                Ok(changed)
            }
            other => {
                tx.rollback().await;
                other.map(|(changed, _)| changed)
            }
        }
    }

    pub(super) async fn sync_list(&self, version: u32) -> Result<Vec<SyncRecord>, PeerError> {
        self.capture_sync().await?;
        let mut tx = self.options.store.begin().await?;
        let list = rows(tx.as_mut()).await;
        tx.rollback().await;
        let device = self
            .options
            .signer
            .key()
            .canonical_text()
            .map_err(|_| PeerError::Invalid("invalid device key"))?;
        let mut list: Vec<_> = list?
            .into_values()
            .filter(|row| {
                records::item(row).is_ok_and(|item| {
                    item.kind.supports(version)
                        && (item.kind != SyncKind::DeviceActivity || item.id == device)
                })
            })
            .collect();
        list.sort_by(|a, b| {
            (&a.kind, &a.record.envelope.id).cmp(&(&b.kind, &b.record.envelope.id))
        });
        Ok(list)
    }

    /// records that this device is in use now and which app it runs.
    pub(super) async fn write_activity(&self) -> Result<SyncRecord, PeerError> {
        let _state = self.state.lock().await;
        let now = self.options.clock.now();
        if let Some(app) = self.sync_options().and_then(|options| options.app.clone()) {
            let look = DeviceAppearance {
                app: Some(app),
                ..Default::default()
            };
            // a malformed app from the host must not stop the activity entry.
            if !look.valid() {
                self.finding("device_app_invalid", "the app this device runs is invalid");
            } else if let Err(error) = self
                .write_device_appearance(self.options.signer.key(), look)
                .await
            {
                self.finding("device_app_invalid", error);
            }
        }
        let device = self
            .options
            .signer
            .key()
            .canonical_text()
            .map_err(|_| PeerError::Invalid("invalid device key"))?;
        let mut tx = self.options.store.begin().await?;
        let result = async {
            let mut row = records::empty(ACTIVITY, &device, now.get())?;
            row.record.fields = BTreeMap::from([
                ("lastActiveAt".to_owned(), json!(now)),
                ("app".to_owned(), json!(self.options.agent)),
                (
                    "platform".to_owned(),
                    json!(self.sync_options().expect("sync is configured").platform),
                ),
            ]);
            let mut clock = sync_clock(tx.as_mut(), self.options.signer.key()).await?;
            let id = RecordId::new(records::key(&row)?).map_err(PeerError::Invalid)?;
            if let Some(old) = tx.load_opaque(MARKS, &id, RecordLimits::DEFAULT).await? {
                let old: SyncRecord = serde_json::from_value(old.value)?;
                row.record.envelope.rev = old.record.envelope.rev + 1;
            }
            stamped(&mut clock, &mut row, now)?;
            row_save(tx.as_mut(), &row, now).await?;
            save(tx.as_mut(), CLOCK, CLOCK, now, &encode_hlc(&clock)).await?;
            Ok::<_, PeerError>(row)
        }
        .await;
        match result {
            Ok(row) => {
                tx.commit().await?;
                Ok(row)
            }
            Err(error) => {
                tx.rollback().await;
                Err(error)
            }
        }
    }

    /// moves a thread's read marker forward; `None` when it already reads that far.
    pub(in crate::peer::core) async fn write_chat_read(
        &self,
        thread: &str,
        up_to: &OrderedCursor,
    ) -> Result<Option<SyncRecord>, PeerError> {
        let _state = self.state.lock().await;
        let now = self.options.clock.now();
        let mut tx = self.options.store.begin().await?;
        let device = self.options.signer.key();
        match write_chat_read(tx.as_mut(), device, thread, up_to, now).await {
            Ok(Some(row)) => {
                tx.commit().await?;
                Ok(Some(row))
            }
            other => {
                tx.rollback().await;
                other
            }
        }
    }

    /// each thread's read marker, by thread id.
    pub(in crate::peer::core) async fn chat_reads(
        &self,
    ) -> Result<HashMap<String, OrderedCursor>, PeerError> {
        let mut tx = self.options.store.begin().await?;
        let held = rows(tx.as_mut()).await;
        tx.rollback().await;
        Ok(held?
            .into_values()
            .filter(|row| row.kind == CHAT_READ)
            .filter_map(|row| {
                let marker = row
                    .record
                    .fields
                    .get("upTo")
                    .and_then(records::chat_marker)?;
                Some((row.record.envelope.id, marker))
            })
            .collect())
    }

    pub(in crate::peer::core) async fn chat_mutes(
        &self,
    ) -> Result<HashMap<String, bool>, PeerError> {
        let mut tx = self.options.store.begin().await?;
        let held = rows(tx.as_mut()).await;
        tx.rollback().await;
        Ok(held?
            .into_values()
            .filter(|row| row.kind == CHAT_MUTE && row.record.envelope.v == 1)
            .filter_map(|row| {
                let muted = row.record.fields.get("muted")?.as_bool()?;
                Some((row.record.envelope.id, muted))
            })
            .collect())
    }

    pub(in crate::peer::core) async fn write_chat_mute(
        &self,
        thread: &str,
        muted: bool,
    ) -> Result<(), PeerError> {
        let state = self.state.lock().await;
        self.write_private_fields(
            CHAT_MUTE,
            thread,
            BTreeMap::from([("muted".into(), json!(muted))]),
        )
        .await?;
        drop(state);
        self.changed();
        Ok(())
    }

    /// tells this identity's other devices to clear `thread` up to `at`.
    pub(in crate::peer::core) async fn write_chat_clear(
        &self,
        thread: &str,
        at: UnixMillis,
    ) -> Result<(), PeerError> {
        self.write_private_fields(
            CHAT_CLEAR,
            thread,
            BTreeMap::from([("at".into(), json!(at.get()))]),
        )
        .await
    }

    pub(in crate::peer::core) async fn read_device_appearances(
        &self,
    ) -> Result<HashMap<String, DeviceAppearance>, PeerError> {
        let mut tx = self.options.store.begin().await?;
        let held = tx.list_opaque(MARKS, RecordLimits::DEFAULT).await;
        tx.rollback().await;
        let prefix = format!("[\"{DEVICE_APPEARANCE}\",");
        Ok(held?
            .into_iter()
            .filter(|row| row.id.as_str().starts_with(&prefix) && row.deleted_at.is_none())
            .filter_map(|row| records::parse(row.value, crate::sync::messages::DEVICE_SYNC_VERSION))
            .filter_map(|row| {
                Some((
                    row.record.envelope.id,
                    records::appearance(&row.record.fields)?,
                ))
            })
            .collect())
    }

    pub(in crate::peer::core::devices) async fn write_device_appearance(
        &self,
        key: &PeerKey,
        edit: DeviceAppearance,
    ) -> Result<(), PeerError> {
        let id = key
            .canonical_text()
            .map_err(|_| PeerError::Invalid("invalid device key"))?;
        self.write_private_fields(
            DEVICE_APPEARANCE,
            &id,
            serde_json::from_value(serde_json::to_value(edit)?)?,
        )
        .await
    }

    async fn write_private_fields(
        &self,
        kind: &str,
        id: &str,
        changes: BTreeMap<String, Value>,
    ) -> Result<(), PeerError> {
        let now = self.options.clock.now();
        let mut tx = self.options.store.begin().await?;
        let result = async {
            let base = records::empty(kind, id, now.get())?;
            let key = RecordId::new(records::key(&base)?).map_err(PeerError::Invalid)?;
            let old: SyncRecord = tx
                .load_opaque(MARKS, &key, RecordLimits::DEFAULT)
                .await?
                .map(|row| serde_json::from_value(row.value))
                .transpose()?
                .unwrap_or(base);
            if old.record.envelope.v != 1 {
                return Err(PeerError::Invalid("unsupported sync record version"));
            }
            let mut next = old.clone();
            next.record.fields.extend(changes);
            let mut clock = sync_clock(tx.as_mut(), self.options.signer.key()).await?;
            if !update_fields(&mut clock, &old, &mut next, now)? {
                return Ok(None);
            }
            row_save(tx.as_mut(), &next, now).await?;
            save(tx.as_mut(), CLOCK, CLOCK, now, &encode_hlc(&clock)).await?;
            Ok(Some(next))
        }
        .await;
        match result {
            Ok(row) => {
                tx.commit().await?;
                self.queue_sync(row.into_iter().collect());
                Ok(())
            }
            Err(error) => {
                tx.rollback().await;
                Err(error)
            }
        }
    }

    pub(super) async fn apply_sync(
        &self,
        peer: &PeerKey,
        records: Vec<Value>,
        version: u32,
    ) -> Result<Vec<SkewItem>, PeerError> {
        self.ensure_hydrated().await?;
        let mut state = self.state.lock().await;
        let directory_gate = self.directory.gate.lock().await;
        self.require_sync_peer(peer).await?;
        let appearance_targets = if records
            .iter()
            .any(|value| value.get("kind").and_then(Value::as_str) == Some(DEVICE_APPEARANCE))
        {
            self.device_set(self.key()).await?.map(|set| {
                set.devices
                    .into_iter()
                    .map(|entry| entry.key)
                    .collect::<HashSet<_>>()
            })
        } else {
            None
        };
        self.capture_sync_locked(&state).await?;
        let mut tx = self.options.store.begin().await?;
        let now = self.options.clock.now();
        let result = async {
            let mut held = rows(tx.as_mut()).await?;
            let mut social = self.social_sync_rows(tx.as_mut(), &state).await?;
            let mut clock = sync_clock(tx.as_mut(), self.options.signer.key()).await?;
            let start = clock.clone();
            let mut notices = notices(tx.as_mut(), now).await?;
            let mut skew = Vec::new();
            let mut remembered = state.known.clone();
            let mut staged = Stage::default();
            let mut ignored = 0;
            let mut dropped = 0;
            let mut joined_changed = false;
            for value in records {
                let Some(row) = records::parse(value, version) else {
                    ignored += 1;
                    continue;
                };
                let item = records::item(&row)?;
                if item.kind == SyncKind::DeviceAppearance
                    && !PeerKey::parse(&item.id).is_ok_and(|key| {
                        appearance_targets
                            .as_ref()
                            .is_some_and(|keys| keys.contains(&key))
                    })
                {
                    ignored += 1;
                    continue;
                }
                if item.kind == SyncKind::DeviceActivity
                    && PeerKey::parse(&item.id).ok().as_ref() != Some(peer)
                {
                    self.finding(
                        "sync_record_not_own",
                        "a sibling sent another device's activity",
                    );
                    ignored += 1;
                    continue;
                }
                let key = records::key(&row)?;
                let old = held.get(&key);
                let merged = merge_record(old, &row, now.get() as u64);
                if let Some(stamp) = parse_hlc(&row.record.envelope.hlc) {
                    if !matches!(
                        merged,
                        MergeResult::Keep | MergeResult::Ignore { ahead: None }
                    ) {
                        clock = receive(&clock, &stamp, now.get() as u64)
                            .ok_or(PeerError::Invalid("invalid sync clock"))?;
                    }
                }
                let mut truncated = 0;
                let (mut next, restamp) = match merged {
                    MergeResult::Take(next) | MergeResult::Merge(next) => (next, false),
                    MergeResult::Restamp(next) => (next, true),
                    MergeResult::Labels {
                        record,
                        restamp,
                        dropped,
                    } => {
                        truncated = dropped;
                        (record, restamp)
                    }
                    MergeResult::Ignore { ahead } => {
                        if let Some(ahead) = ahead {
                            skew.push(SkewItem { item, ahead });
                        }
                        ignored += 1;
                        continue;
                    }
                    MergeResult::Keep => continue,
                };
                dropped += truncated;
                // notices compare against what the sibling's write made of the record, before any
                // restamp of the merge itself.
                notices.extend(decide_notices(old, &next, now.get() as u64));
                if restamp {
                    stamped(&mut clock, &mut next, now)?;
                }
                if let Some(record) =
                    stage_row(self, tx.as_mut(), &mut next, social.get(&key), &mut staged).await?
                {
                    if let Some(ending) = friendship_ending(social.get(&key), &record) {
                        staged.friendship_endings.push(ending);
                    }
                    if let Some(peer) = social_peer(&record) {
                        remembered.insert(peer.clone());
                    }
                    social.insert(key.clone(), record);
                }
                joined_changed |= opaque_sync_kind(&next.kind);
                row_save(tx.as_mut(), &next, now).await?;
                held.insert(key, next);
            }
            let mut friendship_endings = Vec::new();
            for (peer, at) in std::mem::take(&mut staged.friendship_endings) {
                let thread = pair_thread(self.key(), &peer)?;
                let cleared_at = held
                    .values()
                    .find(|row| row.kind == CHAT_CLEAR && row.record.envelope.id == thread)
                    .and_then(|row| row.record.fields.get("at").and_then(Value::as_i64));
                if cleared_at.is_none_or(|cleared_at| cleared_at < at.get()) {
                    friendship_endings.push((peer, at));
                }
            }
            staged.friendship_endings = friendship_endings;
            if ignored > 0 {
                self.finding(
                    "sync_records_ignored",
                    format!("{ignored} sync records were ignored"),
                );
            }
            if dropped > 0 {
                self.finding(
                    "tags_merge_truncated",
                    format!("{dropped} friend tags were dropped past the per-friend limit"),
                );
            }
            if start != clock {
                save(tx.as_mut(), CLOCK, CLOCK, now, &encode_hlc(&clock)).await?;
            }
            retain_notices(&mut notices);
            if !notices.is_empty() {
                save(tx.as_mut(), NOTICES, NOTICES, now, &notices).await?;
            }
            if remembered != state.known {
                settings::put_peers(tx.as_mut(), &remembered, now).await?;
            }
            Ok::<_, PeerError>((staged, remembered, skew, joined_changed))
        }
        .await;
        match result {
            Ok((mut staged, remembered, skew, joined_changed)) => {
                tx.commit().await?;
                let new_peer = remembered != state.known;
                state.known = remembered;
                let avatars_changed = staged.avatars_changed;
                let chat_clears = std::mem::take(&mut staged.chat_clears);
                let friendship_endings = std::mem::take(&mut staged.friendship_endings);
                staged.install(self, &mut state);
                if avatars_changed {
                    self.sweep_avatars(&mut state).await?;
                }
                if new_peer {
                    if let Some(ctx) = self.weak.upgrade() {
                        ctx.beat_all(&mut state).await?;
                    }
                }
                drop(directory_gate);
                drop(state);
                for (thread, at) in chat_clears {
                    self.clear_chat_until(&thread, at).await?;
                }
                for (peer, at) in friendship_endings {
                    self.friendship_line_at(&peer, "ended", at).await?;
                }
                if joined_changed {
                    self.changed();
                }
                Ok(skew)
            }
            Err(error) => {
                tx.rollback().await;
                Err(error)
            }
        }
    }

    pub(super) async fn read_sync_notices(&self) -> Result<Vec<SyncNotice>, PeerError> {
        let mut tx = self.options.store.begin().await?;
        let result = notices(tx.as_mut(), self.options.clock.now()).await;
        tx.rollback().await;
        result
    }

    pub(super) async fn undo_sync(&self, id: &str) -> Result<SyncRecord, PeerError> {
        self.capture_sync().await?;
        let mut state = self.state.lock().await;
        let now = self.options.clock.now();
        let mut tx = self.options.store.begin().await?;
        let result = async {
            let mut list = notices(tx.as_mut(), now).await?;
            let index = list
                .iter()
                .position(|notice| notice.id == id)
                .ok_or(PeerError::Invalid("sync notice not found or expired"))?;
            let notice = list.remove(index);
            let key = serde_json::to_string(&[&notice.kind, &notice.record_id])?;
            let current = rows(tx.as_mut())
                .await?
                .remove(&key)
                .ok_or(PeerError::Invalid("sync notice record not found"))?;
            let mut next = current.clone();
            if notice.field == "deleted_at" {
                next.record.envelope.deleted_at = notice.previous.as_i64();
            } else {
                if notice.field == "avatar" {
                    if let Some(hash) = notice.previous.as_str() {
                        if self.options.avatar_store.get(hash).await?.is_none() {
                            return Err(PeerError::Invalid(
                                "the previous avatar picture is not stored",
                            ));
                        }
                    }
                }
                next.record
                    .fields
                    .insert(notice.field.clone(), notice.previous);
            }
            let mut clock = sync_clock(tx.as_mut(), self.options.signer.key()).await?;
            stamped(&mut clock, &mut next, now)?;
            next.record.envelope.rev += 1;
            if notice.kind == "friend_edge" {
                labels::stamp(Some(&current.record), &mut next.record);
            }
            if matches!(notice.kind.as_str(), OWN_PROFILE_KIND | SETTINGS) {
                next.record
                    .field_hlc
                    .insert(notice.field, next.record.envelope.hlc.clone());
            }
            let social = self.social_sync_rows(tx.as_mut(), &state).await?;
            let mut staged = Stage::default();
            stage_row(self, tx.as_mut(), &mut next, social.get(&key), &mut staged).await?;
            row_save(tx.as_mut(), &next, now).await?;
            save(tx.as_mut(), CLOCK, CLOCK, now, &encode_hlc(&clock)).await?;
            save(tx.as_mut(), NOTICES, NOTICES, now, &list).await?;
            Ok::<_, PeerError>((next, staged))
        }
        .await;
        match result {
            Ok((row, staged)) => {
                tx.commit().await?;
                let avatars_changed = staged.avatars_changed;
                staged.install(self, &mut state);
                if avatars_changed {
                    self.sweep_avatars(&mut state).await?;
                }
                Ok(row)
            }
            Err(error) => {
                tx.rollback().await;
                Err(error)
            }
        }
    }

    #[cfg(feature = "test-utils")]
    pub(super) async fn sync_debug(&self) -> Result<Value, PeerError> {
        let mut tx = self.options.store.begin().await?;
        let result = async {
            Ok::<_, PeerError>(json!({
                "rows": rows(tx.as_mut()).await?.into_values().collect::<Vec<_>>(),
                "wall": sync_clock(tx.as_mut(), self.options.signer.key()).await?.0,
            }))
        }
        .await;
        tx.rollback().await;
        result
    }
}

fn social_peer(record: &SocialRecord) -> Option<&PeerKey> {
    match record {
        SocialRecord::FriendEdge(row) => row.peer_key.as_ref(),
        SocialRecord::PendingRequest(row) => Some(&row.body.from.key),
        SocialRecord::OutboundRequest(row) => Some(&row.body.to.key),
        _ => None,
    }
}

fn retain_notices(notices: &mut Vec<SyncNotice>) {
    let mut seen = HashSet::new();
    notices.sort_by_key(|notice| std::cmp::Reverse(notice.at));
    notices.retain(|notice| seen.insert(notice.id.clone()));
    notices.truncate(50);
    while !RecordLimits::DEFAULT.contains(notices) {
        notices.pop();
    }
}

#[derive(Default)]
struct Stage {
    audience: Option<crate::social::PresenceAudience>,
    requests: Option<settings::RequestsAnswer>,
    knocks: Option<settings::KnockAudience>,
    status: Option<Option<crate::social::ProfileStatus>>,
    avatars_changed: bool,
    chat_clears: Vec<(String, UnixMillis)>,
    friendship_endings: Vec<(PeerKey, UnixMillis)>,
}

impl Stage {
    fn install(self, ctx: &Context, state: &mut State) {
        if let Some(audience) = self.audience {
            state.audience = audience;
        }
        if let Some(requests) = self.requests {
            state.requests = Some(requests);
        }
        if let Some(knocks) = self.knocks {
            state.knocks = knocks;
        }
        if let Some(status) = self.status {
            ctx.arm_status(state, status.as_ref());
        }
    }
}

async fn stage_row(
    ctx: &Context,
    tx: &mut dyn SocialTransaction,
    next: &mut SyncRecord,
    local: Option<&SocialRecord>,
    staged: &mut Stage,
) -> Result<Option<SocialRecord>, PeerError> {
    match next.kind.as_str() {
        kind if opaque_sync_kind(kind) => {
            let kind = kind.to_owned();
            let kind = kind.as_str();
            let env = &mut next.record.envelope;
            let id = RecordId::new(&env.id).map_err(PeerError::Invalid)?;
            let limits = RecordLimits::DEFAULT;
            let held = tx.load_opaque(kind, &id, limits).await?;
            if held
                .as_ref()
                .is_some_and(|row| row.v != joined_apps::VERSION)
            {
                return Err(PeerError::Invalid("unsupported synced row version"));
            }
            let revision = held.map(|row| row.revision);
            env.rev = revision.map_or(0, |rev| rev + 1);
            let row = OpaqueSocialRecord::new(
                kind.to_owned(),
                id.clone(),
                env.rev,
                env.updated_at,
                env.deleted_at,
                env.v,
                next.record.fields["value"].clone(),
            )
            .map_err(PeerError::Invalid)?;
            tx.compare_exchange_opaque(kind, &id, revision, row, limits)
                .await?;
        }
        OWN_PROFILE_KIND => {
            let previous = ctx.read_own(tx).await?;
            let avatar = previous.card.avatar.clone();
            let own = records::profile(next, previous)?;
            ctx.write_profile_record(tx, OWN_PROFILE_KIND, OWN_PROFILE_KIND, &own)
                .await?;
            staged.avatars_changed |= own.card.avatar != avatar;
            staged.status = Some(own.status);
        }
        SETTINGS => {
            let before = settings::load_values(tx).await?;
            let mut values = before;
            values.extend(
                next.record
                    .fields
                    .iter()
                    .filter(|(field, value)| match field.as_str() {
                        "reachability" | "profile" => false,
                        "notification_policy" => settings::notification_policy(value).is_some(),
                        "knocks" => settings::knock_audience(value).is_some(),
                        _ => true,
                    })
                    .map(|(field, value)| (field.clone(), value.clone())),
            );
            staged.audience = values
                .get("audience")
                .map(crate::social::parse_presence_audience);
            if let Some(lock) = &ctx.options.setting_locks.presence {
                staged.audience = Some(lock.value);
            }
            staged.requests = values
                .get("requests")
                .cloned()
                .map(serde_json::from_value)
                .transpose()?
                .map(|answer| {
                    ctx.options
                        .setting_locks
                        .requests
                        .as_ref()
                        .map_or(answer, |lock| lock.value)
                });
            if let Some(answer) = staged.requests {
                settings::project_request_answer(ctx, tx, answer, ctx.options.clock.now()).await?;
            }
            staged.knocks = values
                .get("knocks")
                .and_then(settings::knock_audience)
                .map(|answer| {
                    ctx.options
                        .setting_locks
                        .knocks
                        .as_ref()
                        .map_or(answer, |lock| lock.value)
                });
            settings::put_values(tx, ctx.options.clock.now(), values).await?;
        }
        CHAT_CLEAR => {
            if let Some(at) = next
                .record
                .fields
                .get("at")
                .and_then(Value::as_i64)
                .and_then(|at| UnixMillis::new(at).ok())
            {
                staged
                    .chat_clears
                    .push((next.record.envelope.id.clone(), at));
            }
        }
        ACTIVITY | DEVICE_APPEARANCE | CHAT_READ | CHAT_MUTE | IGNORED | INBOX_STATE => {}
        _ => {
            // the store's revision is local concurrency control; the shared winner is the HLC.
            if let Some(local) = local {
                next.record.envelope.rev = next
                    .record
                    .envelope
                    .rev
                    .max(local.revision().saturating_add(1));
            }
            let record = records::materialize(next, local)?;
            staged.avatars_changed |= matches!(record, SocialRecord::FriendEdge(_));
            tx.apply(SocialDelta {
                operations: vec![DeltaOperation::Upsert {
                    record: record.clone(),
                }],
                ..SocialDelta::default()
            })
            .await?;
            return Ok(Some(record));
        }
    }
    Ok(None)
}

fn friendship_ending(
    before: Option<&SocialRecord>,
    after: &SocialRecord,
) -> Option<(PeerKey, UnixMillis)> {
    let (Some(SocialRecord::FriendEdge(before)), SocialRecord::FriendEdge(after)) = (before, after)
    else {
        return None;
    };
    if before.deleted_at.is_some()
        || before.peer_key != after.peer_key
        || !super::super::super::limits::is_friend(before)
    {
        return None;
    }
    Some((
        after.peer_key.clone()?,
        UnixMillis::new(after.deleted_at?).ok()?,
    ))
}

#[cfg(test)]
mod friendship_ending_tests {
    use super::*;
    use crate::friend::{FriendDirection, FriendEdge, FriendStatus};

    #[test]
    fn only_a_live_friend_tombstone_is_an_ending() {
        let peer = PeerKey::parse(&format!("ed25519-v1:{}", "ab".repeat(32))).unwrap();
        let friend = FriendEdge::new(
            "edge",
            Some(peer.clone()),
            None,
            FriendStatus::Accepted,
            FriendDirection::Outbound,
            1,
        );
        let mut removed = friend.clone();
        removed.deleted_at = Some(42);
        let before = SocialRecord::FriendEdge(friend.clone());
        let after = SocialRecord::FriendEdge(removed.clone());
        assert_eq!(
            friendship_ending(Some(&before), &after),
            Some((peer.clone(), UnixMillis::new(42).unwrap()))
        );
        let mut allowed = friend.clone();
        allowed.status = FriendStatus::Allowed;
        assert_eq!(
            friendship_ending(Some(&SocialRecord::FriendEdge(allowed)), &after),
            Some((peer, UnixMillis::new(42).unwrap()))
        );
        assert_eq!(friendship_ending(Some(&after), &after), None);
        assert_eq!(friendship_ending(None, &after), None);
        let mut pending = friend.clone();
        pending.status = FriendStatus::Pending;
        assert_eq!(
            friendship_ending(Some(&SocialRecord::FriendEdge(pending)), &after),
            None
        );
        removed.peer_key =
            Some(PeerKey::parse(&format!("ed25519-v1:{}", "cd".repeat(32))).unwrap());
        assert_eq!(
            friendship_ending(Some(&before), &SocialRecord::FriendEdge(removed)),
            None
        );
        assert_eq!(friendship_ending(Some(&before), &before), None);
    }
}
