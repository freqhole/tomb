use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use zod_gen::{zod_object, zod_record, ZodSchema};
use zod_gen_derive::ZodSchema;

use crate::{
    identity::PeerKey,
    record::RecordLimits,
    social::{
        parse_presence_audience, DeltaOperation, OpaqueSocialRecord, PresenceAudience,
        Reachability, RecordId, RequestMode, SocialDelta, SocialRecord, SocialSnapshot,
        SocialStore, SocialTransaction, UnixMillis,
    },
    sync::hlc::{encode_hlc, parse_hlc, tick, Hlc},
};

use super::{Context, PeerError, State};

pub(super) fn notification_policy(
    value: &Value,
) -> Option<crate::inbox::read_model::NotificationPolicy> {
    serde_json::from_value::<crate::inbox::read_model::NotificationPolicy>(value.clone())
        .ok()
        .filter(|policy| policy.valid())
}

const INDEX_KIND: &str = "peer_core_index";
const INDEX_ID: &str = "peers";
const SETTINGS_KIND: &str = "peer_core_setting";
const SETTINGS_ID: &str = "presence_audience";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[non_exhaustive]
pub enum RequestsAnswer {
    #[serde(rename = "allowed")]
    Allowed,
    #[serde(rename = "not_allowed")]
    NotAllowed,
}

impl RequestsAnswer {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Allowed => "allowed",
            Self::NotAllowed => "not_allowed",
        }
    }

    pub(super) fn request_mode(self) -> RequestMode {
        match self {
            Self::Allowed => RequestMode::Everyone,
            Self::NotAllowed => RequestMode::Nobody,
        }
    }

    pub(super) fn from_request_mode(mode: RequestMode) -> Self {
        match mode {
            RequestMode::Everyone => Self::Allowed,
            RequestMode::Nobody => Self::NotAllowed,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[non_exhaustive]
pub enum SettingName {
    #[serde(rename = "presence")]
    Presence,
    #[serde(rename = "requests")]
    Requests,
    #[serde(rename = "reachability")]
    Reachability,
    #[serde(rename = "knocks")]
    Knocks,
}

impl SettingName {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Presence => "presence",
            Self::Requests => "requests",
            Self::Reachability => "reachability",
            Self::Knocks => "knocks",
        }
    }
}

impl std::fmt::Display for SettingName {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[non_exhaustive]
pub struct SettingLock<T> {
    pub value: T,
    pub reason: String,
}

// every field is one lowercase word, so the names need no rename.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[serde(default, deny_unknown_fields)]
#[non_exhaustive]
pub struct SettingLocks {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub presence: Option<SettingLock<PresenceAudience>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requests: Option<SettingLock<RequestsAnswer>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reachability: Option<SettingLock<Reachability>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub knocks: Option<SettingLock<KnockAudience>>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
pub enum KnockAudience {
    #[default]
    #[serde(rename = "friends")]
    Friends,
    #[serde(rename = "off")]
    Off,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[non_exhaustive]
pub enum RelayUse {
    #[default]
    #[serde(rename = "use")]
    Use,
    #[serde(rename = "off")]
    Off,
}

// every field is one lowercase word, so the names need no rename.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[non_exhaustive]
pub struct PeerSettings {
    pub presence: PresenceAudience,
    pub requests: RequestsAnswer,
    pub reachability: Reachability,
    pub knocks: KnockAudience,
    pub relay_use: BTreeMap<String, RelayUse>,
    pub locks: SettingLocks,
}

impl ZodSchema for PeerSettings {
    fn zod_schema() -> String {
        zod_object(&[
            ("presence", &PresenceAudience::zod_schema()),
            ("requests", &RequestsAnswer::zod_schema()),
            ("reachability", &Reachability::zod_schema()),
            ("knocks", &KnockAudience::zod_schema()),
            ("relay_use", &zod_record(&RelayUse::zod_schema())),
            ("locks", &SettingLocks::zod_schema()),
        ])
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
#[non_exhaustive]
pub struct SettingsPatch {
    pub presence: Option<PresenceAudience>,
    pub requests: Option<RequestsAnswer>,
    pub reachability: Option<Reachability>,
    pub knocks: Option<KnockAudience>,
}

pub(super) struct Stored {
    pub peers: HashSet<PeerKey>,
    pub reachability: Option<Reachability>,
    pub audience: Option<PresenceAudience>,
    pub requests: Option<RequestsAnswer>,
    pub knocks: Option<KnockAudience>,
    pub relay_use: BTreeMap<String, RelayUse>,
}

pub(super) fn knock_audience(value: &Value) -> Option<KnockAudience> {
    serde_json::from_value(value.clone()).ok()
}

pub(super) enum Change {
    Reachability(Reachability),
    Audience(PresenceAudience),
    Requests(RequestsAnswer),
    Knocks(KnockAudience),
}

pub(super) async fn load(store: &dyn SocialStore) -> Result<Stored, PeerError> {
    let index_id = RecordId::new(INDEX_ID).map_err(PeerError::Invalid)?;
    let settings_id = RecordId::new(SETTINGS_ID).map_err(PeerError::Invalid)?;
    let mut tx = store.begin().await?;
    let loaded = async {
        Ok::<_, PeerError>((
            tx.load_opaque(INDEX_KIND, &index_id, RecordLimits::DEFAULT)
                .await?,
            tx.load_opaque(SETTINGS_KIND, &settings_id, RecordLimits::DEFAULT)
                .await?,
        ))
    }
    .await;
    tx.rollback().await;
    let (index, settings) = loaded?;

    let peers = index
        .filter(|record| record.deleted_at.is_none())
        .map(|record| serde_json::from_value(record.value))
        .transpose()?
        .unwrap_or_default();
    let values = settings
        .filter(|record| record.deleted_at.is_none())
        .map(|record| {
            record
                .value
                .as_object()
                .cloned()
                .ok_or(PeerError::Invalid("peer settings are not an object"))
        })
        .transpose()?
        .unwrap_or_default();
    let reachability = values
        .get("reachability")
        .cloned()
        .map(serde_json::from_value)
        .transpose()?;
    let audience = values.get("audience").map(parse_presence_audience);
    let requests = values
        .get("requests")
        .cloned()
        .map(serde_json::from_value)
        .transpose()?;
    let relay_use = values
        .get("relay_use")
        .cloned()
        .and_then(|value| serde_json::from_value(value).ok())
        .unwrap_or_default();

    Ok(Stored {
        peers,
        reachability,
        audience,
        requests,
        knocks: values.get("knocks").and_then(knock_audience),
        relay_use,
    })
}

#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum BackupExportError {
    #[error("backup export is not configured")]
    NotAvailable,
    #[error(transparent)]
    Peer(#[from] PeerError),
    #[cfg(feature = "backup")]
    #[error(transparent)]
    Bundle(#[from] crate::backup::BackupError),
}

impl super::PeerCore {
    /// builds an encrypted file using the backup's existing unlock slots, without contacting a hub.
    pub async fn export_backup(&self) -> Result<Vec<u8>, BackupExportError> {
        #[cfg(feature = "backup")]
        return super::backup::export(&self.inner).await;
        #[cfg(not(feature = "backup"))]
        Err(BackupExportError::NotAvailable)
    }
}

pub(super) async fn save_peer(
    store: &dyn SocialStore,
    known: &HashSet<PeerKey>,
    peer: &PeerKey,
    now: UnixMillis,
) -> Result<(), PeerError> {
    let id = RecordId::new(INDEX_ID).map_err(PeerError::Invalid)?;
    let mut peers = known
        .iter()
        .chain(std::iter::once(peer))
        .map(|key| {
            key.canonical_text()
                .map_err(|_| PeerError::Invalid("invalid peer key"))
        })
        .collect::<Result<Vec<_>, _>>()?;
    peers.sort_unstable();
    save(
        store,
        INDEX_KIND,
        &id,
        now,
        Value::Array(peers.into_iter().map(Value::String).collect()),
    )
    .await
}

pub(super) async fn save_changes(
    ctx: &Context,
    changes: &[Change],
    now: UnixMillis,
) -> Result<(), PeerError> {
    let id = RecordId::new(SETTINGS_ID).map_err(PeerError::Invalid)?;
    let mut tx = ctx.options.store.begin().await?;
    let existing = tx
        .load_opaque(SETTINGS_KIND, &id, RecordLimits::DEFAULT)
        .await?;
    let mut values = match existing
        .as_ref()
        .filter(|record| record.deleted_at.is_none())
    {
        Some(record) => record
            .value
            .as_object()
            .cloned()
            .ok_or(PeerError::Invalid("peer settings are not an object"))?,
        None => serde_json::Map::new(),
    };
    for change in changes {
        let (field, value) = match change {
            Change::Reachability(Reachability::Open) => ("reachability", json!("open")),
            Change::Reachability(Reachability::Friends) => ("reachability", json!("friends")),
            Change::Reachability(Reachability::Nobody) => ("reachability", json!("nobody")),
            Change::Audience(PresenceAudience::Friends) => ("audience", json!("friends")),
            Change::Audience(PresenceAudience::Everyone) => ("audience", json!("everyone")),
            Change::Audience(PresenceAudience::Nobody) => ("audience", json!("nobody")),
            Change::Requests(RequestsAnswer::Allowed) => ("requests", json!("allowed")),
            Change::Requests(RequestsAnswer::NotAllowed) => ("requests", json!("not_allowed")),
            Change::Knocks(audience) => ("knocks", json!(audience)),
        };
        values.insert(field.to_owned(), value);
    }
    let result = async {
        let next = next_record(
            SETTINGS_KIND,
            id.clone(),
            existing.as_ref(),
            now,
            Value::Object(values),
        )?;
        tx.compare_exchange_opaque(
            SETTINGS_KIND,
            &id,
            existing.as_ref().map(|record| record.revision),
            next,
            RecordLimits::DEFAULT,
        )
        .await?;
        if let Some(answer) = changes.iter().find_map(|change| match change {
            Change::Requests(answer) => Some(*answer),
            _ => None,
        }) {
            project_request_answer(ctx, tx.as_mut(), answer, now).await?;
        }
        Ok::<_, PeerError>(())
    }
    .await;
    if let Err(error) = result {
        tx.rollback().await;
        return Err(error);
    }
    tx.commit().await?;
    Ok(())
}

pub(super) async fn project_request_answer(
    ctx: &Context,
    tx: &mut dyn SocialTransaction,
    answer: RequestsAnswer,
    now: UnixMillis,
) -> Result<(), PeerError> {
    let snapshot = tx.load(&ctx.scope(std::iter::empty::<&PeerKey>())).await?;
    let mut policy = snapshot.policy;
    let mode = answer.request_mode();
    if policy.request_mode == mode {
        return Ok(());
    }
    policy.request_mode = mode;
    policy.envelope.rev = policy
        .envelope
        .rev
        .checked_add(1)
        .ok_or(PeerError::Invalid("social policy revision overflow"))?;
    policy.envelope.updated_at = now.get();
    tx.apply(SocialDelta {
        operations: vec![DeltaOperation::Upsert {
            record: SocialRecord::SocialPolicy(policy),
        }],
        ..SocialDelta::default()
    })
    .await?;
    Ok(())
}

pub(super) async fn project_request_answer_store(
    ctx: &Context,
    answer: RequestsAnswer,
    now: UnixMillis,
) -> Result<(), PeerError> {
    let mut tx = ctx.options.store.begin().await?;
    if let Err(error) = project_request_answer(ctx, tx.as_mut(), answer, now).await {
        tx.rollback().await;
        return Err(error);
    }
    tx.commit().await?;
    Ok(())
}

pub(super) fn snapshot(
    state: &State,
    policy: &SocialSnapshot,
    locks: &SettingLocks,
    relay_use: BTreeMap<String, RelayUse>,
) -> PeerSettings {
    PeerSettings {
        presence: locks
            .presence
            .as_ref()
            .map_or(state.audience, |lock| lock.value),
        requests: locks.requests.as_ref().map_or_else(
            || {
                state.requests.unwrap_or_else(|| {
                    RequestsAnswer::from_request_mode(policy.policy.request_mode)
                })
            },
            |lock| lock.value,
        ),
        reachability: locks
            .reachability
            .as_ref()
            .map_or(state.reachability, |lock| lock.value),
        knocks: state.knocks,
        relay_use,
        locks: locks.clone(),
    }
}

pub(super) async fn put_peers(
    tx: &mut dyn SocialTransaction,
    peers: &HashSet<PeerKey>,
    now: UnixMillis,
) -> Result<(), PeerError> {
    let id = RecordId::new(INDEX_ID).map_err(PeerError::Invalid)?;
    put(tx, INDEX_KIND, &id, now, serde_json::to_value(peers)?).await
}

pub(super) async fn load_values(
    tx: &mut dyn SocialTransaction,
) -> Result<serde_json::Map<String, Value>, PeerError> {
    let id = RecordId::new(SETTINGS_ID).map_err(PeerError::Invalid)?;
    Ok(tx
        .load_opaque(SETTINGS_KIND, &id, RecordLimits::DEFAULT)
        .await?
        .filter(|row| row.deleted_at.is_none())
        .map(|row| serde_json::from_value(row.value))
        .transpose()?
        .unwrap_or_default())
}

pub(super) async fn put_values(
    tx: &mut dyn SocialTransaction,
    now: UnixMillis,
    values: serde_json::Map<String, Value>,
) -> Result<(), PeerError> {
    let id = RecordId::new(SETTINGS_ID).map_err(PeerError::Invalid)?;
    put(tx, SETTINGS_KIND, &id, now, Value::Object(values)).await
}

pub(super) async fn set_app_activity(
    ctx: &Context,
    app: &str,
    enabled: bool,
) -> Result<(), PeerError> {
    let now = ctx.options.clock.now();
    let mut tx = ctx.options.store.begin().await?;
    let result = async {
        let mut values = load_values(tx.as_mut()).await?;
        let mut activity = values
            .get("app_activity")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        activity.insert(app.to_owned(), Value::Bool(enabled));
        values.insert("app_activity".to_owned(), Value::Object(activity));
        if !enabled {
            update_app_statuses(&mut values, ctx, app, None, now.get())?;
        }
        put_values(tx.as_mut(), now, values).await
    }
    .await;
    if let Err(error) = result {
        tx.rollback().await;
        return Err(error);
    }
    tx.commit().await?;
    Ok(())
}

pub(super) async fn app_activity(ctx: &Context, app: &str) -> Result<bool, PeerError> {
    let mut tx = ctx.options.store.begin().await?;
    let values = load_values(tx.as_mut()).await?;
    tx.rollback().await;
    Ok(values
        .get("app_activity")
        .and_then(Value::as_object)
        .and_then(|activity| activity.get(app))
        .and_then(Value::as_bool)
        .unwrap_or(false))
}

pub(super) async fn set_app_status(
    ctx: &Context,
    app: &str,
    status: Option<crate::social::ProfileStatus>,
) -> Result<(), PeerError> {
    let now = ctx.options.clock.now();
    let mut tx = ctx.options.store.begin().await?;
    let result = async {
        let mut values = load_values(tx.as_mut()).await?;
        let enabled = values
            .get("app_activity")
            .and_then(Value::as_object)
            .and_then(|activity| activity.get(app))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !enabled {
            return Err(PeerError::Invalid("app status activity is disabled"));
        }
        update_app_statuses(&mut values, ctx, app, status, now.get())?;
        put_values(tx.as_mut(), now, values).await
    }
    .await;
    if let Err(error) = result {
        tx.rollback().await;
        return Err(error);
    }
    tx.commit().await?;
    Ok(())
}

pub(super) async fn clear_app_status(ctx: &Context, app: &str) -> Result<(), PeerError> {
    let now = ctx.options.clock.now();
    let mut tx = ctx.options.store.begin().await?;
    let result = async {
        let mut values = load_values(tx.as_mut()).await?;
        update_app_statuses(&mut values, ctx, app, None, now.get())?;
        put_values(tx.as_mut(), now, values).await
    }
    .await;
    if let Err(error) = result {
        tx.rollback().await;
        return Err(error);
    }
    tx.commit().await?;
    Ok(())
}

fn update_app_statuses(
    values: &mut serde_json::Map<String, Value>,
    ctx: &Context,
    app: &str,
    status: Option<crate::social::ProfileStatus>,
    now: i64,
) -> Result<(), PeerError> {
    let mut statuses = values
        .get("app_statuses")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut latest: Option<Hlc> = statuses
        .values()
        .filter_map(|row| row.get("hlc")?.as_str().and_then(parse_hlc))
        .max_by(|left, right| encode_hlc(left).cmp(&encode_hlc(right)));
    let origin = ctx
        .key()
        .canonical_text()
        .map_err(|_| PeerError::Invalid("invalid app status origin"))?;
    let local = latest.take().unwrap_or((0, 0, origin.clone()));
    let mut clock =
        tick(&local, now as u64).ok_or(PeerError::Invalid("app status clock overflow"))?;
    clock.2 = origin;
    let hlc = encode_hlc(&clock).ok_or(PeerError::Invalid("invalid app status clock"))?;
    statuses.insert(app.to_owned(), json!({ "status": status, "hlc": hlc }));
    values.insert("app_statuses".to_owned(), Value::Object(statuses));
    Ok(())
}

async fn save(
    store: &dyn SocialStore,
    kind: &str,
    id: &RecordId,
    now: UnixMillis,
    value: Value,
) -> Result<(), PeerError> {
    let mut tx = store.begin().await?;
    put(tx.as_mut(), kind, id, now, value).await?;
    tx.commit().await?;
    Ok(())
}

pub(super) async fn put(
    tx: &mut dyn SocialTransaction,
    kind: &str,
    id: &RecordId,
    now: UnixMillis,
    value: Value,
) -> Result<(), PeerError> {
    let existing = tx.load_opaque(kind, id, RecordLimits::DEFAULT).await?;
    let next = next_record(kind, id.clone(), existing.as_ref(), now, value)?;
    tx.compare_exchange_opaque(
        kind,
        id,
        existing.map(|record| record.revision),
        next,
        RecordLimits::DEFAULT,
    )
    .await?;
    Ok(())
}

pub(super) async fn set_relay_use(
    ctx: &Context,
    app: &str,
    relay_use: RelayUse,
) -> Result<(), PeerError> {
    ctx.update_synced_setting("relay_use", |value| {
        let mut choices: BTreeMap<String, RelayUse> = value
            .cloned()
            .and_then(|value| serde_json::from_value(value).ok())
            .unwrap_or_default();
        choices.insert(app.to_owned(), relay_use);
        Ok(serde_json::to_value(choices)?)
    })
    .await?;
    ctx.changed();
    Ok(())
}

fn next_record(
    kind: &str,
    id: RecordId,
    existing: Option<&OpaqueSocialRecord>,
    now: UnixMillis,
    value: Value,
) -> Result<OpaqueSocialRecord, PeerError> {
    let revision = existing
        .map(|record| record.revision.checked_add(1))
        .unwrap_or(Some(0))
        .ok_or(PeerError::Invalid("peer record revision overflow"))?;
    OpaqueSocialRecord::new(kind.to_owned(), id, revision, now.get(), None, 1, value)
        .map_err(PeerError::Invalid)
}
