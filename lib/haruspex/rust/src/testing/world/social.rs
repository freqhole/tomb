use std::collections::HashSet;

use async_trait::async_trait;

use crate::{
    identity::{Ed25519Signer, PeerKey},
    peer::bootstrap::BootstrapError,
    record::RecordLimits,
    social::{
        decision_ids_for, DecisionIds, Effect, EffectExecutor, EffectReceipt, EffectReport,
        EffectStatus, Introduction, OpaqueSocialRecord, RelayDelivery, RelayEvent,
        RelayOriginBinding, RequestId, SocialRecordKind, SocialRuntime, SocialScope, SocialStore,
        UnixMillis,
    },
};

use super::cast::{cast_secret, CastPerson};

pub(crate) struct NoSeedTraffic;

#[async_trait]
impl EffectExecutor for NoSeedTraffic {
    async fn execute(&self, effects: &[Effect]) -> Vec<EffectReport> {
        effects
            .iter()
            .map(|effect| {
                EffectReport::Executed(EffectReceipt {
                    effect_id: effect.id.clone(),
                    status: EffectStatus::Failed,
                })
            })
            .collect()
    }
}

pub(crate) fn cast_introduction(person: &CastPerson) -> Introduction {
    Introduction {
        name: person.name.clone(),
        bio: Some(person.bio.clone()),
        avatar: None,
        accent: Some(person.accent),
        message: None,
        via: None,
        vouched_by: None,
    }
}

pub(crate) fn cast_peer(person: &CastPerson) -> PeerKey {
    Ed25519Signer::from_seed(&cast_secret(&person.seed))
        .key()
        .clone()
}

pub(crate) fn cast_scope(local_peer: PeerKey, peer: PeerKey) -> SocialScope {
    SocialScope {
        local_peer,
        peers: vec![peer],
        record_kinds: vec![
            SocialRecordKind::SocialPolicy,
            SocialRecordKind::AppGrant,
            SocialRecordKind::FriendEdge,
            SocialRecordKind::PendingRequest,
            SocialRecordKind::OutboundRequest,
        ],
        group_ids: Vec::new(),
    }
}

pub(crate) fn ids(
    event_key: &str,
    kind: &str,
    peer: &PeerKey,
    request_id: &RequestId,
) -> Result<DecisionIds, BootstrapError> {
    decision_ids_for(
        event_key,
        kind,
        peer,
        request_id.as_str(),
        Some(&format!("seed-edge:{event_key}")),
    )
    .map_err(BootstrapError::failed)
}

pub(crate) async fn receive_seed_event(
    social: &SocialRuntime<'_>,
    local_peer: &PeerKey,
    remote: &Ed25519Signer,
    scope: &SocialScope,
    event: RelayEvent,
    now: UnixMillis,
    ids: &DecisionIds,
) -> Result<(), BootstrapError> {
    let binding = RelayOriginBinding::new(remote.key().clone(), local_peer.clone(), event.clone());
    let evidence = serde_json::to_vec(
        &remote.sign(&crate::social::statement_bytes(&binding).map_err(BootstrapError::failed)?),
    )
    .map_err(BootstrapError::failed)?;
    social
        .receive_direct(
            scope,
            remote.key(),
            RelayDelivery::new(local_peer.clone(), &evidence),
            event,
            now,
            ids,
        )
        .await
        .map_err(BootstrapError::failed)?;
    Ok(())
}

pub(crate) async fn seed_peer_index(
    store: &dyn SocialStore,
    local_peer: &PeerKey,
    peers: &[PeerKey],
    now: UnixMillis,
) -> Result<(), BootstrapError> {
    // peer core hydrates this index before it sends presence heartbeats.
    let id = crate::social::RecordId::new("peers").map_err(BootstrapError::failed)?;
    let mut tx = store.begin().await.map_err(BootstrapError::failed)?;
    let existing = tx
        .load_opaque("peer_core_index", &id, RecordLimits::DEFAULT)
        .await
        .map_err(BootstrapError::failed)?;
    let mut known = existing
        .as_ref()
        .filter(|record| record.deleted_at.is_none())
        .map(|record| serde_json::from_value::<HashSet<PeerKey>>(record.value.clone()))
        .transpose()
        .map_err(BootstrapError::failed)?
        .unwrap_or_default();
    known.extend(peers.iter().filter(|&peer| peer != local_peer).cloned());
    let mut serialized = known
        .iter()
        .map(|peer| peer.canonical_text().map_err(BootstrapError::failed))
        .collect::<Result<Vec<_>, _>>()?;
    serialized.sort_unstable();
    let revision = existing
        .as_ref()
        .map(|record| record.revision.checked_add(1))
        .unwrap_or(Some(0))
        .ok_or_else(|| BootstrapError::failed("peer index revision overflow"))?;
    let next = OpaqueSocialRecord::new(
        "peer_core_index".to_owned(),
        id.clone(),
        revision,
        now.get(),
        None,
        1,
        serde_json::Value::Array(
            serialized
                .into_iter()
                .map(serde_json::Value::String)
                .collect(),
        ),
    )
    .map_err(BootstrapError::failed)?;
    tx.compare_exchange_opaque(
        "peer_core_index",
        &id,
        existing.map(|record| record.revision),
        next,
        RecordLimits::DEFAULT,
    )
    .await
    .map_err(BootstrapError::failed)?;
    tx.commit().await.map_err(BootstrapError::failed)
}
