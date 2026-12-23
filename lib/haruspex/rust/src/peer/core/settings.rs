use std::collections::HashSet;

use serde_json::{json, Value};

use crate::{
    identity::PeerKey,
    record::RecordLimits,
    social::{
        parse_presence_audience, OpaqueSocialRecord, PresenceAudience, Reachability, RecordId,
        SocialStore, SocialTransaction, UnixMillis,
    },
};

use super::PeerError;

const INDEX_KIND: &str = "peer_core_index";
const INDEX_ID: &str = "peers";
const SETTINGS_KIND: &str = "peer_core_setting";
const SETTINGS_ID: &str = "presence_audience";

pub(super) struct Stored {
    pub peers: HashSet<PeerKey>,
    pub reachability: Option<Reachability>,
    pub audience: Option<PresenceAudience>,
}

pub(super) enum Change {
    Reachability(Reachability),
    Audience(PresenceAudience),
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

    Ok(Stored {
        peers,
        reachability,
        audience,
    })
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

pub(super) async fn save_change(
    store: &dyn SocialStore,
    change: Change,
    now: UnixMillis,
) -> Result<(), PeerError> {
    let (field, value) = match change {
        Change::Reachability(Reachability::Open) => ("reachability", json!("open")),
        Change::Reachability(Reachability::Friends) => ("reachability", json!("friends")),
        Change::Reachability(Reachability::Nobody) => ("reachability", json!("nobody")),
        Change::Audience(PresenceAudience::Friends) => ("audience", json!("friends")),
        Change::Audience(PresenceAudience::Everyone) => ("audience", json!("everyone")),
        Change::Audience(PresenceAudience::Nobody) => ("audience", json!("nobody")),
    };
    let id = RecordId::new(SETTINGS_ID).map_err(PeerError::Invalid)?;
    let mut tx = store.begin().await?;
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
    values.insert(field.to_owned(), value);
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
        existing.map(|record| record.revision),
        next,
        RecordLimits::DEFAULT,
    )
    .await?;
    tx.commit().await?;
    Ok(())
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
