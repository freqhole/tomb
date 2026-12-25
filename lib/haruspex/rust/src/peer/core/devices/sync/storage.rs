use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{de::DeserializeOwned, Serialize};
use serde_json::{json, Value};

use crate::{
    identity::PeerKey,
    record::RecordLimits,
    social::{DeltaOperation, RecordId, SocialDelta, SocialRecord, SocialTransaction, UnixMillis},
    sync::{
        hlc::{encode_hlc, parse_hlc, receive, tick, Hlc},
        labels,
        merge::{merge_record, MergeResult, SyncRecord},
        messages::{SkewItem, SyncKind},
        notices::{decide_notices, SyncNotice},
    },
};

use super::{records, Context, PeerError};
use crate::peer::core::{profile::OWN_PROFILE_KIND, settings, State};

const MARKS: &str = "peer_core_sync_rows";
const NOTICES: &str = "sync_notices";
const CLOCK: &str = "sync_clock";
const SETTINGS: &str = "peer_settings";
const ACTIVITY: &str = "device_activity";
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
    tx.list_opaque(MARKS, RecordLimits::DEFAULT)
        .await?
        .into_iter()
        .map(|row| {
            Ok((
                row.id.as_str().to_owned(),
                serde_json::from_value(row.value)?,
            ))
        })
        .collect()
}

async fn row_save(
    tx: &mut dyn SocialTransaction,
    row: &SyncRecord,
    now: UnixMillis,
) -> Result<(), PeerError> {
    save(tx, MARKS, &records::key(row)?, now, row).await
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
    row.record.envelope.updated_at = now.get();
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

impl Context {
    async fn sync_clock(&self, tx: &mut dyn SocialTransaction) -> Result<Hlc, PeerError> {
        let device = self
            .options
            .signer
            .key()
            .canonical_text()
            .map_err(|_| PeerError::Invalid("invalid device key"))?;
        Ok(load::<String>(tx, CLOCK)
            .await?
            .and_then(|stamp| parse_hlc(&stamp))
            .filter(|stamp| stamp.2 == device)
            .unwrap_or((0, 0, device)))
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

    pub(super) async fn capture_sync_locked(
        &self,
        state: &State,
    ) -> Result<Vec<SyncRecord>, PeerError> {
        let mut tx = self.options.store.begin().await?;
        let now = self.options.clock.now();
        let result = async {
            let held = rows(tx.as_mut()).await?;
            let mut clock = self.sync_clock(tx.as_mut()).await?;
            let before = clock.clone();
            let mut dirty = false;
            let mut changed = Vec::new();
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

    pub(super) async fn write_activity(&self) -> Result<SyncRecord, PeerError> {
        let _state = self.state.lock().await;
        let now = self.options.clock.now();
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
            let mut clock = self.sync_clock(tx.as_mut()).await?;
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

    pub(super) async fn apply_sync(
        &self,
        peer: &PeerKey,
        records: Vec<Value>,
        version: u32,
    ) -> Result<Vec<SkewItem>, PeerError> {
        self.capture_sync().await?;
        let mut state = self.state.lock().await;
        let _gate = self.directory.gate.lock().await;
        self.require_sync_peer(peer).await?;
        let mut tx = self.options.store.begin().await?;
        let now = self.options.clock.now();
        let result = async {
            let mut held = rows(tx.as_mut()).await?;
            let mut social = self.social_sync_rows(tx.as_mut(), &state).await?;
            let mut clock = self.sync_clock(tx.as_mut()).await?;
            let start = clock.clone();
            let mut notices = notices(tx.as_mut(), now).await?;
            let mut skew = Vec::new();
            let mut remembered = state.known.clone();
            let mut staged = Stage::default();
            let mut ignored = 0;
            let mut dropped = 0;
            for value in records {
                let Some(row) = records::parse(value, version) else {
                    ignored += 1;
                    continue;
                };
                let item = records::item(&row)?;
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
                    if let Some(peer) = social_peer(&record) {
                        remembered.insert(peer.clone());
                    }
                    social.insert(key.clone(), record);
                }
                row_save(tx.as_mut(), &next, now).await?;
                held.insert(key, next);
            }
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
            Ok::<_, PeerError>((staged, remembered, skew))
        }
        .await;
        match result {
            Ok((staged, remembered, skew)) => {
                tx.commit().await?;
                let new_peer = remembered != state.known;
                state.known = remembered;
                staged.install(self, &mut state);
                if new_peer {
                    if let Some(ctx) = self.weak.upgrade() {
                        if ctx.beat_all(&mut state).await? {
                            ctx.ensure_presence_tick(&mut state)?;
                        }
                    }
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
            let mut clock = self.sync_clock(tx.as_mut()).await?;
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
                staged.install(self, &mut state);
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
                "wall": self.sync_clock(tx.as_mut()).await?.0,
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
    status: Option<Option<crate::social::ProfileStatus>>,
}

impl Stage {
    fn install(self, ctx: &Context, state: &mut State) {
        if let Some(audience) = self.audience {
            state.audience = audience;
        }
        if let Some(requests) = self.requests {
            state.requests = Some(requests);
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
        OWN_PROFILE_KIND => {
            let own = records::profile(next, ctx.read_own(tx).await?)?;
            ctx.write_profile_record(tx, OWN_PROFILE_KIND, OWN_PROFILE_KIND, &own)
                .await?;
            staged.status = Some(own.status);
        }
        SETTINGS => {
            let before = settings::load_values(tx).await?;
            let mut values = before;
            values.extend(
                next.record
                    .fields
                    .iter()
                    .filter(|(field, _)| !matches!(field.as_str(), "reachability" | "profile"))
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
            settings::put_values(tx, ctx.options.clock.now(), values).await?;
        }
        ACTIVITY => {}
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
