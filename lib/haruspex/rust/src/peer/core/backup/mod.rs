//! the `peer.backup` facade: turns the backup on with a recovery code and one hub, keeps the
//! hub's bundle fresh within the floor interval, opts out, rotates, and restores from a code.
//! the bundle and its slots come from `crate::backup`; the hub holds it as `haruspex:backup`.

use std::{collections::BTreeMap, sync::Arc};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use zod_gen_derive::ZodSchema;

use crate::{
    backup::{
        add_slot, arm_backup_key, build, import, recovery_string, BackupError, BackupMaintenance,
        BackupRng, BackupScope, BackupTarget, BuildInput, ControlRecord, DatasetKey,
        DatasetRegistry, Datasets, KeySlot, RecoveryCode, SealedBackupKey, SizePolicy, TargetKind,
        Unlock, CONTROL_DATASET,
    },
    devices::BackupKeyStatus,
    identity::{
        signing::{base64url_decode, base64url_encode},
        Ed25519Signer, PeerKey,
    },
    protocol::{RelayAckReason, RelayAckResult, RelayGetBy, RelayMessage, RELAY_LOCATOR_KIND},
    record::{canonical_json, RecordLimits},
    relay::relay_header_aad,
    social::{OpaqueSocialRecord, RecordId, UnixMillis},
};

use super::{
    devices::{BackupChange, DeviceChangeRefusal},
    relay::used_app_relay_keys as hubs,
    Context, PeerCore, PeerError,
};

mod copies;
mod export;
mod restore;
pub use copies::{BackupCopies, BackupCopy, BackupCopyChanged, BackupCopyFound, BackupCopyState};
pub use export::{BackupExportSummary, BackupFile, ExportAvatar};
pub use restore::{
    open_backup, preview_backup, recover_from_backup, BackupPreview, ChatImport, OpenedBackup,
    Recovered, RestoreRefusal, RestoreRefused,
};

const STATE_KIND: &str = "backup_state";
const STATE_ID: &str = "local";
/// the state keeps slots and the control record; larger than the default limits.
const STATE_LIMITS: RecordLimits = RecordLimits::new(256 * 1024, 8);
const SUITE: &str = "key-1";
const SLOT: &str = "bundle";
/// a weekly refresh stays ahead of even a viewer's 30-day retention.
const REFRESH_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const TTL_MS: u64 = 90 * 24 * 60 * 60 * 1000;

/// why a backup step did not happen (plan 3.7); `code()` is stable and names a catalog key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ZodSchema, thiserror::Error)]
#[serde(tag = "code")]
#[non_exhaustive]
pub enum BackupReason {
    #[error("passkey prf unavailable: {}", .reason.code())]
    #[serde(rename = "prf_unavailable")]
    PrfUnavailable { reason: PrfUnavailable },
    #[error("no backup found")]
    #[serde(rename = "backup_not_found")]
    BackupNotFound,
    #[error("backup bundle invalid")]
    #[serde(rename = "bundle_invalid")]
    BundleInvalid,
    #[error("authorizer not registered")]
    #[serde(rename = "authorizer_not_registered")]
    AuthorizerNotRegistered,
    #[error("rules too new")]
    #[serde(rename = "rules_too_new")]
    RulesTooNew,
    #[error("backup hub unreachable")]
    #[serde(rename = "hub_unreachable")]
    HubUnreachable,
    #[error("recovery code invalid")]
    #[serde(rename = "recovery_code_invalid")]
    RecoveryCodeInvalid,
    #[error("backup bundle too large")]
    #[serde(rename = "bundle_too_large")]
    BundleTooLarge,
    #[error("no backup hub configured")]
    #[serde(rename = "no_hub")]
    NoHub,
    /// the export needs an active, non-frozen device of a proven, non-retired identity.
    #[error("device not active")]
    #[serde(rename = "device_not_active")]
    DeviceNotActive,
    /// the device history kept changing while the export read its snapshot.
    #[error("snapshot changed")]
    #[serde(rename = "snapshot_changed")]
    SnapshotChanged,
    /// the file is another identity's; restoring it here needs this device erased first.
    #[error("backup of another account")]
    #[serde(rename = "wrong_account")]
    WrongAccount,
    #[error("backup failed")]
    #[serde(rename = "failed")]
    Failed,
}

/// why a passkey gave no PRF result (plan 3.5); the passkey port (BACKUP-1b) reports these.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
pub enum PrfUnavailable {
    #[serde(rename = "no_prf_extension")]
    NoPrfExtension,
    #[serde(rename = "unsupported_authenticator")]
    UnsupportedAuthenticator,
    #[serde(rename = "salt_rejected")]
    SaltRejected,
    #[serde(rename = "ceremony_denied")]
    CeremonyDenied,
    #[serde(rename = "unknown")]
    Unknown,
}

impl PrfUnavailable {
    pub fn code(&self) -> &'static str {
        match self {
            PrfUnavailable::NoPrfExtension => "no_prf_extension",
            PrfUnavailable::UnsupportedAuthenticator => "unsupported_authenticator",
            PrfUnavailable::SaltRejected => "salt_rejected",
            PrfUnavailable::CeremonyDenied => "ceremony_denied",
            PrfUnavailable::Unknown => "unknown",
        }
    }
}

impl BackupReason {
    pub fn code(&self) -> &'static str {
        match self {
            BackupReason::PrfUnavailable { .. } => "prf_unavailable",
            BackupReason::BackupNotFound => "backup_not_found",
            BackupReason::BundleInvalid => "bundle_invalid",
            BackupReason::AuthorizerNotRegistered => "authorizer_not_registered",
            BackupReason::RulesTooNew => "rules_too_new",
            BackupReason::HubUnreachable => "hub_unreachable",
            BackupReason::RecoveryCodeInvalid => "recovery_code_invalid",
            BackupReason::BundleTooLarge => "bundle_too_large",
            BackupReason::NoHub => "no_hub",
            BackupReason::DeviceNotActive => "device_not_active",
            BackupReason::SnapshotChanged => "snapshot_changed",
            BackupReason::WrongAccount => "wrong_account",
            BackupReason::Failed => "failed",
        }
    }

    /// the en-US catalog key: `backup-` and the code in kebab case, without a `backup_` prefix.
    pub fn catalog_key(&self) -> String {
        let code = self.code();
        format!(
            "backup-{}",
            code.strip_prefix("backup_")
                .unwrap_or(code)
                .replace('_', "-")
        )
    }
}

impl From<BackupError> for BackupReason {
    fn from(error: BackupError) -> Self {
        match error {
            BackupError::RecoveryCodeInvalid | BackupError::RecoveryCodeUnsupported => {
                BackupReason::RecoveryCodeInvalid
            }
            BackupError::BundleInvalid(_) => BackupReason::BundleInvalid,
            BackupError::TooLarge { .. } => BackupReason::BundleTooLarge,
            _ => BackupReason::Failed,
        }
    }
}

#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum PeerBackupError {
    #[error(transparent)]
    Reason(#[from] BackupReason),
    /// a reason with a detail worth showing.
    #[error("{detail}")]
    Refused {
        reason: BackupReason,
        detail: String,
    },
    #[error(transparent)]
    Peer(#[from] PeerError),
}

impl PeerBackupError {
    pub fn reason(&self) -> Option<&BackupReason> {
        match self {
            PeerBackupError::Reason(reason) | PeerBackupError::Refused { reason, .. } => {
                Some(reason)
            }
            PeerBackupError::Peer(_) => None,
        }
    }

    fn refused(reason: BackupReason, detail: impl Into<String>) -> Self {
        PeerBackupError::Refused {
            reason,
            detail: detail.into(),
        }
    }
}

/// where the recovery code stands in device history.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[non_exhaustive]
pub enum RecoveryCodeStatus {
    /// there never was one.
    #[serde(rename = "none")]
    None,
    #[serde(rename = "armed")]
    Armed,
    /// revoked or replaced.
    #[serde(rename = "removed")]
    Removed,
    /// a recovery with it stands.
    #[serde(rename = "used")]
    Used,
}

/// the recovery code as device history knows it: this device's own code, else an armed one,
/// else the newest. `stale`: a device was removed after the code was made, so the app should
/// offer to make a new one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ZodSchema)]
#[non_exhaustive]
pub struct RecoveryCodeState {
    pub state: RecoveryCodeStatus,
    /// the backup key, shown in the devices list as a recovery-only entry.
    pub key: Option<PeerKey>,
    #[serde(rename = "addedAt")]
    pub added_at: Option<i64>,
    pub stale: bool,
}

/// history imported from a file into this identity; conversations that already had messages
/// are skipped whole.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ZodSchema)]
#[non_exhaustive]
pub struct BackupImported {
    pub scope: BackupScope,
    #[serde(rename = "createdAt")]
    pub created_at: u64,
    pub threads: u64,
    pub messages: u64,
    pub skipped: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
pub enum BackupState {
    /// not set up yet: `enable` shows the recovery code once.
    #[serde(rename = "off")]
    Off,
    #[serde(rename = "on")]
    On,
    #[serde(rename = "opted_out")]
    OptedOut,
    /// no relay is configured to hold a bundle.
    #[serde(rename = "no_hub")]
    NoHub,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ZodSchema)]
pub struct BackupStatus {
    pub state: BackupState,
    pub hub: Option<PeerKey>,
    #[serde(rename = "lastOkAt")]
    pub last_ok_at: Option<u64>,
    pub seq: u64,
    pub generation: u64,
    /// something changed since the last bundle the hub acked.
    pub pending: bool,
    pub reason: Option<BackupReason>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ZodSchema)]
pub struct BackupEnabled {
    /// shown once; `None` when backup was already on.
    #[serde(rename = "recoveryCode")]
    pub recovery_code: Option<String>,
    pub status: BackupStatus,
}

/// an opened bundle, not applied: the caller confirms before anything is imported (plan 3.7).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupRestored {
    pub identity_id: String,
    pub created_at: u64,
    pub generation: u64,
    pub friends: usize,
    pub datasets: Datasets,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ZodSchema)]
pub struct BackupDatasetUsage {
    pub name: String,
    pub bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ZodSchema)]
pub struct BackupHubUsage {
    pub hub: PeerKey,
    pub used: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed: Option<u64>,
    /// the relay's per-put cap for `haruspex:backup`, not its storage quota.
    #[serde(rename = "bundleCap", skip_serializing_if = "Option::is_none")]
    pub bundle_cap: Option<u64>,
    pub datasets: Vec<BackupDatasetUsage>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ZodSchema)]
pub struct BackupUsage {
    pub hubs: Vec<BackupHubUsage>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Stored {
    #[serde(default)]
    opted_out: bool,
    #[serde(default)]
    control: Option<ControlRecord>,
    /// assumption (CHAT): the dataset key stays on the device beside `W` (plan 3.7 step 7).
    #[serde(default)]
    key: Option<String>,
    #[serde(default)]
    generation: u64,
    #[serde(default)]
    slots: Vec<KeySlot>,
    /// the digest of the datasets the hub last acked.
    #[serde(default)]
    digest: Option<String>,
    #[serde(default)]
    armed_at: Option<i64>,
    #[serde(default)]
    reason: Option<BackupReason>,
    /// the armed backup key's maintenance material: export seals files under its wrap key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    maintenance: Option<StoredMaintenance>,
    /// the apps chosen to keep a copy of the backup file, and those still being removed.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    copies: Vec<copies::StoredCopy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    copies_armed_at: Option<i64>,
}

#[derive(Clone, Serialize, Deserialize)]
struct StoredMaintenance {
    backup_key: SealedBackupKey,
    /// base64url.
    wrap_key: String,
    locator: String,
    hubs: Vec<PeerKey>,
    /// base64url; signs this code's app copies, so a new code also rotates it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    write_seed: Option<String>,
}

impl std::fmt::Debug for StoredMaintenance {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StoredMaintenance")
            .field("backup_key", &self.backup_key.key)
            .finish_non_exhaustive()
    }
}

impl StoredMaintenance {
    fn new(maintenance: &BackupMaintenance) -> Self {
        Self {
            backup_key: maintenance.backup_key.clone(),
            wrap_key: base64url_encode(&maintenance.wrap_key),
            locator: maintenance.locator.clone(),
            hubs: maintenance.hubs.clone(),
            write_seed: Some(base64url_encode(&BackupRng::Os.draw::<32>())),
        }
    }

    fn wrap_key(&self) -> Option<[u8; 32]> {
        base64url_decode(&self.wrap_key)?.try_into().ok()
    }
}

impl Stored {
    fn enabled(&self) -> Option<&ControlRecord> {
        self.control.as_ref().filter(|control| control.enabled)
    }

    fn dataset_key(&self) -> Option<DatasetKey> {
        let bytes: [u8; 32] = base64url_decode(self.key.as_deref()?)?.try_into().ok()?;
        Some(DatasetKey::from_bytes(bytes))
    }
}

async fn load(ctx: &Context) -> Result<(Stored, Option<u64>), PeerError> {
    let id = RecordId::new(STATE_ID).map_err(PeerError::Invalid)?;
    let mut tx = ctx.options.store.begin().await?;
    let row = tx.load_opaque(STATE_KIND, &id, STATE_LIMITS).await;
    tx.rollback().await;
    let row = row?;
    let revision = row.as_ref().map(|row| row.revision);
    let stored = row
        .filter(|row| row.deleted_at.is_none())
        .and_then(|row| serde_json::from_value(row.value).ok())
        .unwrap_or_default();
    Ok((stored, revision))
}

/// writes `stored` if nobody wrote since `revision`; a lost race is an error.
async fn save(ctx: &Context, stored: &Stored, revision: Option<u64>) -> Result<u64, PeerError> {
    let id = RecordId::new(STATE_ID).map_err(PeerError::Invalid)?;
    let now = ctx.options.clock.now().get();
    let next = revision.map_or(0, |revision| revision + 1);
    let row = OpaqueSocialRecord::new(
        STATE_KIND.into(),
        id.clone(),
        next,
        now,
        None,
        1,
        serde_json::to_value(stored)?,
    )
    .map_err(PeerError::Invalid)?;
    let mut tx = ctx.options.store.begin().await?;
    match tx
        .compare_exchange_opaque(STATE_KIND, &id, revision, row, STATE_LIMITS)
        .await
    {
        Ok(()) => tx.commit().await?,
        Err(error) => {
            tx.rollback().await;
            return Err(error.into());
        }
    }
    Ok(next)
}

/// the datasets this peer backs up, without the control record.
// assumption (CHAT): `identity` carries the identity key only until the device log is exported
// (SEC-1); `friends` is the live accepted edges.
async fn datasets(ctx: &Context) -> Result<Datasets, PeerError> {
    ctx.ensure_hydrated().await?;
    let mut friends = {
        let state = ctx.state.lock().await;
        let snapshot = ctx.read(ctx.scope(state.known.iter())).await?;
        snapshot
            .edges
            .iter()
            .filter(|edge| {
                edge.deleted_at.is_none()
                    && matches!(
                        edge.status,
                        crate::friend::FriendStatus::Accepted
                            | crate::friend::FriendStatus::Allowed
                    )
            })
            .filter_map(|edge| edge.peer_key.as_ref()?.canonical_text().ok())
            .collect::<Vec<_>>()
    };
    friends.sort();
    friends.dedup();
    let key = ctx
        .key()
        .canonical_text()
        .map_err(|_| PeerError::Invalid("invalid local key"))?;
    let profile = serde_json::to_value(ctx.own_profile().await?)?;
    Ok(BTreeMap::from([
        ("identity".to_owned(), json!({ "key": key })),
        ("profile".to_owned(), profile),
        (
            "friends".to_owned(),
            Value::Array(
                friends
                    .into_iter()
                    .map(|peer| json!({ "peer": peer }))
                    .collect(),
            ),
        ),
    ]))
}

fn digest(datasets: &Datasets) -> Result<String, PeerError> {
    let text = canonical_json(&serde_json::to_value(datasets)?)?;
    Ok(blake3::hash(text.as_bytes()).to_hex().to_string())
}

/// a stable bundle identity id: the first 16 bytes of `blake3(identity key)`, as a v4 uuid.
fn identity_id(ctx: &Context) -> Result<uuid::Uuid, PeerError> {
    let key = ctx
        .key()
        .canonical_text()
        .map_err(|_| PeerError::Invalid("invalid local key"))?;
    let hash = blake3::hash(key.as_bytes());
    let bytes: [u8; 16] = hash.as_bytes()[..16].try_into().expect("16 of 32 bytes");
    Ok(uuid::Builder::from_random_bytes(bytes).into_uuid())
}

fn build_bundle(
    ctx: &Context,
    stored: &Stored,
    key: &DatasetKey,
    datasets: &Datasets,
) -> Result<Result<Vec<u8>, BackupError>, PeerError> {
    Ok(build(
        &BuildInput {
            identity_id: identity_id(ctx)?,
            created_at: u64::try_from(ctx.options.clock.now().get()).unwrap_or_default(),
            generation: stored.generation,
            key,
            slots: &stored.slots,
            datasets,
        },
        &DatasetRegistry::standard(),
        &SizePolicy::default(),
        &mut BackupRng::Os,
    ))
}

fn hub_bound(target: &BackupTarget, hub: &PeerKey) -> bool {
    let Ok(text) = hub.canonical_text() else {
        return false;
    };
    target
        .hub_slot_state
        .as_ref()
        .and_then(|state| state.get("bound")?.as_array().cloned())
        .is_some_and(|bound| bound.iter().any(|entry| entry.as_str() == Some(&text)))
}

fn mark_bound(target: &mut BackupTarget, hub: &PeerKey) {
    let Ok(text) = hub.canonical_text() else {
        return;
    };
    let mut bound = target
        .hub_slot_state
        .as_ref()
        .and_then(|state| state.get("bound")?.as_array().cloned())
        .unwrap_or_default();
    if !bound.iter().any(|entry| entry.as_str() == Some(&text)) {
        bound.push(Value::from(text));
    }
    target.hub_slot_state = Some(json!({ "bound": bound }));
}

/// one request and its answer with `hub`, after a hello that agrees on relay items v2.
async fn exchange(
    ctx: &Context,
    hub: &PeerKey,
    message: &RelayMessage,
) -> Result<RelayMessage, BackupReason> {
    ctx.with_deadline(async {
        super::relay::exchange(ctx, hub, message)
            .await
            .ok_or(PeerError::Invalid("backup hub unreachable"))
    })
    .await
    .map_err(|_| BackupReason::HubUnreachable)
}

/// builds the bundle and puts it at every hub of every target; updates `stored` on success.
async fn put(ctx: &Context, stored: &mut Stored) -> Result<(), PeerError> {
    let (Some(mut control), Some(key)) = (stored.control.clone(), stored.dataset_key()) else {
        return Ok(());
    };
    let mut datasets = datasets(ctx).await?;
    let fresh = digest(&datasets)?;
    let now = ctx.options.clock.now().get();
    let seq = control.last_seq + 1;
    let mut carried = control.clone();
    carried.last_seq = seq;
    carried.last_ok_at = u64::try_from(now).ok();
    datasets.insert(CONTROL_DATASET.to_owned(), serde_json::to_value(&carried)?);
    let bytes = match build_bundle(ctx, stored, &key, &datasets)? {
        Ok(bytes) => bytes,
        Err(error) => {
            stored.reason = Some(error.into());
            return Ok(());
        }
    };
    let mut reason = None;
    let mut acked = 0;
    let mut targets = control.targets.clone();
    for target in &mut targets {
        for hub in target.hubs.clone() {
            let header = relay_header_aad(SUITE, RELAY_LOCATOR_KIND, &target.locator, Some(SLOT));
            let Some(proof) =
                control.put_proof(&hub, &header, &bytes, seq, !hub_bound(target, &hub))
            else {
                reason = Some(BackupReason::Failed);
                continue;
            };
            let message = RelayMessage::Put {
                v: 2,
                kind: RELAY_LOCATOR_KIND.to_owned(),
                target: target.locator.clone(),
                payload: base64url_encode(&bytes),
                suite: Some(SUITE.to_owned()),
                ttl_ms: Some(TTL_MS),
                slot: Some(SLOT.to_owned()),
                app: None,
                proof: Some(proof),
                admission: None,
            };
            match exchange(ctx, &hub, &message).await {
                Ok(RelayMessage::Ack {
                    result,
                    reason: refusal,
                    ..
                }) => match (result, refusal) {
                    (RelayAckResult::Stored | RelayAckResult::Duplicate, _) => {
                        mark_bound(target, &hub);
                        acked += 1;
                    }
                    (_, Some(RelayAckReason::RateLimited)) => {}
                    (_, Some(RelayAckReason::TooLarge | RelayAckReason::QuotaBytes)) => {
                        reason = Some(BackupReason::BundleTooLarge);
                    }
                    (_, refusal) => {
                        ctx.finding(
                            "backup_refused",
                            format!("a hub refused the backup: {refusal:?}"),
                        );
                        reason = Some(BackupReason::HubUnreachable);
                    }
                },
                Ok(_) => reason = Some(BackupReason::HubUnreachable),
                Err(failed) => reason = Some(failed),
            }
        }
    }
    control.targets = targets;
    if acked > 0 {
        control.last_seq = seq;
        control.last_ok_at = u64::try_from(now).ok();
        stored.digest = Some(fresh);
    }
    stored.control = Some(control);
    stored.reason = reason;
    Ok(())
}

/// asks every hub of every target to drop the slot; consumes one `seq`. one entry per hub, with
/// the reason it did not answer.
async fn retract(
    ctx: &Context,
    control: &mut ControlRecord,
) -> Vec<(PeerKey, Option<BackupReason>)> {
    let seq = control.last_seq + 1;
    let mut results = Vec::new();
    for target in &control.targets {
        for hub in &target.hubs {
            let Some(proof) = control.retract_proof(hub, &target.locator, seq) else {
                continue;
            };
            let message = RelayMessage::Retract {
                v: 2,
                ids: None,
                kind: Some(RELAY_LOCATOR_KIND.to_owned()),
                slot: Some(SLOT.to_owned()),
                target: Some(target.locator.clone()),
                proof: Some(proof),
            };
            let failed = exchange(ctx, hub, &message).await.err();
            results.push((hub.clone(), failed));
        }
    }
    control.last_seq = seq;
    results
}

fn failure(results: Vec<(PeerKey, Option<BackupReason>)>) -> Option<BackupReason> {
    results
        .into_iter()
        .filter_map(|(_, reason)| reason)
        .next_back()
}

/// the opt-out: retracts the bundle from its hubs and stops maintenance; kept across restarts.
async fn opt_out(
    ctx: &Context,
) -> Result<(Stored, Vec<(PeerKey, Option<BackupReason>)>), PeerError> {
    let (mut stored, revision) = load(ctx).await?;
    let mut results = Vec::new();
    if let Some(mut control) = stored.control.take() {
        if control.enabled {
            results = retract(ctx, &mut control).await;
        }
        control.enabled = false;
        stored.control = Some(control);
    }
    stored.opted_out = true;
    stored.armed_at = None;
    stored.reason = failure(results.clone());
    save(ctx, &stored, revision).await?;
    ctx.changed();
    Ok((stored, results))
}

/// erase: opts this device's backup out; one entry per hub, with the reason it did not answer.
pub(super) async fn retract_for_erase(
    ctx: &Context,
) -> Result<Vec<(PeerKey, Option<BackupReason>)>, PeerError> {
    let _gate = ctx.backup_gate.lock().await;
    Ok(opt_out(ctx).await?.1)
}

/// a fresh code, dataset key, write key and slot for `hub` at `generation`.
fn fresh(stored: &mut Stored, hub: PeerKey, generation: u64, rng: &mut BackupRng) -> String {
    let code = RecoveryCode::generate(rng);
    let key = DatasetKey::generate(rng);
    let mut control = ControlRecord::new(rng);
    let unlock = Unlock::RecoveryCode(code.clone());
    let slot = add_slot(&unlock, generation, &key, rng);
    let slot_id = match &slot {
        KeySlot::RecoveryCode { slot_id, .. } => *slot_id,
        _ => uuid::Uuid::nil(),
    };
    if let Some(previous) = &stored.control {
        control.last_seq = previous.last_seq;
    }
    control.targets = vec![BackupTarget {
        slot_id,
        credential_id: None,
        kind: TargetKind::RecoveryCode,
        locator: unlock.locator(),
        hubs: vec![hub],
        hub_slot_state: None,
    }];
    stored.opted_out = false;
    stored.control = Some(control);
    stored.key = Some(base64url_encode(key.as_bytes()));
    stored.generation = generation;
    stored.slots = vec![slot];
    stored.digest = None;
    stored.reason = None;
    code.text()
}

async fn status(ctx: &Context, stored: &Stored) -> Result<BackupStatus, PeerError> {
    let hubs = hubs(ctx).await?;
    let control = stored.enabled();
    let state = if stored.opted_out {
        BackupState::OptedOut
    } else if control.is_some() {
        BackupState::On
    } else if hubs.is_empty() {
        BackupState::NoHub
    } else {
        BackupState::Off
    };
    let pending = match control {
        Some(_) => stored.digest.as_deref() != Some(digest(&datasets(ctx).await?)?.as_str()),
        None => false,
    };
    Ok(BackupStatus {
        state,
        hub: stored
            .control
            .as_ref()
            .and_then(|control| control.targets.first()?.hubs.first().cloned())
            .or_else(|| (!stored.opted_out).then(|| hubs.first().cloned()).flatten()),
        last_ok_at: stored
            .control
            .as_ref()
            .and_then(|control| control.last_ok_at),
        seq: stored
            .control
            .as_ref()
            .map_or(0, |control| control.last_seq),
        generation: stored.generation,
        pending,
        reason: stored.reason.clone(),
    })
}

/// re-arms the maintenance timer at the next floor boundary; writes the armed time so only the
/// newest timer acts.
async fn arm(ctx: &Arc<Context>) -> Result<(), PeerError> {
    let (mut stored, revision) = load(ctx).await?;
    let Some(control) = stored.enabled() else {
        return Ok(());
    };
    let floor = i64::try_from(control.interval_floor_ms).unwrap_or(i64::MAX);
    let now = ctx.options.clock.now().get();
    let last = control
        .last_ok_at
        .and_then(|at| i64::try_from(at).ok())
        .unwrap_or(now);
    let at = last
        .saturating_add(floor)
        .max(now.saturating_add(floor))
        .min(crate::social::MAX_UNIX_MILLIS);
    stored.armed_at = Some(at);
    save(ctx, &stored, revision).await?;
    let weak = Arc::downgrade(ctx);
    // the armed time in the state retires an older timer, so the cancel handle is not kept.
    let _ = ctx.options.clock.schedule(
        UnixMillis::new(at).map_err(PeerError::Invalid)?,
        Box::new(move || {
            let Some(ctx) = weak.upgrade() else {
                return;
            };
            let task = weak.clone();
            ctx.tasks.lock().unwrap().spawn_on(
                async move {
                    if let Some(ctx) = task.upgrade() {
                        if let Err(error) = tick(&ctx, at).await {
                            ctx.finding("backup_failed", error);
                        }
                    }
                },
                &ctx.runtime,
            );
        }),
    );
    Ok(())
}

/// the maintenance step: put when the datasets changed (or a month passed) and the floor since
/// the last acked put has passed.
// boxed with an explicit `Send`, since the timer it re-arms spawns it again.
fn tick(
    ctx: &Arc<Context>,
    at: i64,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), PeerError>> + Send + '_>> {
    Box::pin(maintain(ctx, at))
}

async fn maintain(ctx: &Arc<Context>, at: i64) -> Result<(), PeerError> {
    let _gate = ctx.backup_gate.lock().await;
    let (mut stored, revision) = load(ctx).await?;
    let Some(control) = stored.enabled() else {
        return Ok(());
    };
    if stored.armed_at != Some(at) {
        return Ok(());
    }
    let now = ctx.options.clock.now().get();
    let last = control.last_ok_at.and_then(|at| i64::try_from(at).ok());
    let floor = i64::try_from(control.interval_floor_ms).unwrap_or(i64::MAX);
    let changed = stored.digest.as_deref() != Some(digest(&datasets(ctx).await?)?.as_str());
    let stale = last.is_none_or(|last| now - last >= REFRESH_MS);
    let floored = last.is_none_or(|last| now - last >= floor);
    if (changed || stale) && floored {
        put(ctx, &mut stored).await?;
        save(ctx, &stored, revision).await?;
        ctx.changed();
    }
    arm(ctx).await
}

/// arms maintenance when backup is on; called once as the peer opens.
pub(super) fn start(ctx: &Arc<Context>) {
    copies::start(ctx);
    let weak = Arc::downgrade(ctx);
    ctx.tasks.lock().unwrap().spawn_on(
        async move {
            if let Some(ctx) = weak.upgrade() {
                let _gate = ctx.backup_gate.lock().await;
                if let Err(error) = arm(&ctx).await {
                    ctx.finding("backup_failed", error);
                }
            }
        },
        &ctx.runtime,
    );
}

/// `peer.backup`: the backup facade over the peer's store and its relays.
pub struct PeerBackup<'a> {
    core: &'a PeerCore,
}

impl PeerCore {
    pub fn backup(&self) -> PeerBackup<'_> {
        PeerBackup { core: self }
    }
}

impl PeerBackup<'_> {
    fn ctx(&self) -> &Arc<Context> {
        &self.core.inner
    }

    pub async fn status(&self) -> Result<BackupStatus, PeerError> {
        let (stored, _) = load(self.ctx()).await?;
        status(self.ctx(), &stored).await
    }

    pub async fn usage(&self) -> Result<BackupUsage, PeerBackupError> {
        let ctx = self.ctx();
        let (stored, _) = load(ctx).await?;
        let control = stored.enabled();
        let target_hubs = if let Some(control) = &stored.control {
            control
                .targets
                .iter()
                .flat_map(|target| target.hubs.iter().cloned())
                .collect::<Vec<_>>()
        } else {
            hubs(ctx).await?
        };
        let mut unique_hubs = Vec::new();
        for hub in target_hubs {
            if !unique_hubs.contains(&hub) {
                unique_hubs.push(hub);
            }
        }
        let dataset_values = if control.is_some() {
            datasets(ctx).await?
        } else {
            Datasets::new()
        };
        let dataset_sizes = dataset_values
            .iter()
            .map(|(name, value)| {
                let bytes = u64::try_from(canonical_json(value)?.len())
                    .map_err(|_| PeerError::Invalid("backup dataset too large"))?;
                Ok(BackupDatasetUsage {
                    name: name.clone(),
                    bytes,
                })
            })
            .collect::<Result<Vec<_>, PeerError>>()?;
        let used = dataset_sizes
            .iter()
            .map(|dataset| dataset.bytes)
            .sum::<u64>();
        let mut reports = Vec::with_capacity(unique_hubs.len());
        for hub in unique_hubs {
            let limits = match exchange(ctx, &hub, &RelayMessage::Info { v: 2 }).await {
                Ok(RelayMessage::Limits { kinds, .. }) => kinds,
                _ => return Err(BackupReason::HubUnreachable.into()),
            };
            let kind = limits.get(RELAY_LOCATOR_KIND);
            let remaining = kind
                .and_then(|kind| kind.quota_remaining)
                .map(|quota| quota.bytes);
            reports.push(BackupHubUsage {
                hub,
                used,
                allowed: remaining
                    .map(|bytes| {
                        used.checked_add(bytes)
                            .ok_or(PeerError::Invalid("relay quota exceeds supported size"))
                    })
                    .transpose()?,
                bundle_cap: kind.map(|kind| kind.max_payload_bytes),
                datasets: dataset_sizes.clone(),
            });
        }
        Ok(BackupUsage { hubs: reports })
    }

    /// turns backup on with `hub` (or the first relay in use) and a new recovery code, shown
    /// once, and puts the first bundle. already on: nothing changes and no code is returned.
    // assumption (CHAT): "default on once a key source exists" means the app calls this when
    // setup finishes; the facade does not turn itself on, since the code must be shown once.
    pub async fn enable(&self, hub: Option<PeerKey>) -> Result<BackupEnabled, PeerBackupError> {
        let ctx = self.ctx();
        let _gate = ctx.backup_gate.lock().await;
        let (mut stored, revision) = load(ctx).await?;
        if stored.enabled().is_some() {
            return Ok(BackupEnabled {
                recovery_code: None,
                status: status(ctx, &stored).await?,
            });
        }
        let hub = match hub {
            Some(hub) => hub,
            None => hubs(ctx)
                .await?
                .into_iter()
                .next()
                .ok_or(BackupReason::NoHub)?,
        };
        let generation = stored.generation + 1;
        let code = fresh(&mut stored, hub, generation, &mut BackupRng::Os);
        put(ctx, &mut stored).await?;
        save(ctx, &stored, revision).await?;
        arm(ctx).await?;
        ctx.changed();
        Ok(BackupEnabled {
            recovery_code: Some(code),
            status: status(ctx, &stored).await?,
        })
    }

    /// the opt-out: retracts the bundle from its hubs and stops maintenance; kept across restarts.
    pub async fn disable(&self) -> Result<BackupStatus, PeerError> {
        let _gate = self.ctx().backup_gate.lock().await;
        let (stored, _) = opt_out(self.ctx()).await?;
        status(self.ctx(), &stored).await
    }

    /// a new recovery code, dataset key and write key (generation + 1); the old slot is retracted.
    pub async fn rotate(&self) -> Result<BackupEnabled, PeerBackupError> {
        let ctx = self.ctx();
        let _gate = ctx.backup_gate.lock().await;
        let (mut stored, revision) = load(ctx).await?;
        let Some(mut control) = stored.enabled().cloned() else {
            return Err(BackupReason::Failed.into());
        };
        let hub = control
            .targets
            .first()
            .and_then(|target| target.hubs.first().cloned())
            .ok_or(BackupReason::NoHub)?;
        let retracted = failure(retract(ctx, &mut control).await);
        stored.control = Some(control);
        let generation = stored.generation + 1;
        let code = fresh(&mut stored, hub, generation, &mut BackupRng::Os);
        put(ctx, &mut stored).await?;
        if stored.reason.is_none() {
            stored.reason = retracted;
        }
        save(ctx, &stored, revision).await?;
        arm(ctx).await?;
        ctx.changed();
        Ok(BackupEnabled {
            recovery_code: Some(code),
            status: status(ctx, &stored).await?,
        })
    }

    /// finds and opens the bundle for `code` at the relays in use; nothing is applied.
    pub async fn restore(&self, code: &str) -> Result<BackupRestored, PeerBackupError> {
        let ctx = self.ctx();
        let unlock = Unlock::RecoveryCode(RecoveryCode::parse(code).map_err(BackupReason::from)?);
        let hubs = hubs(ctx).await?;
        if hubs.is_empty() {
            return Err(BackupReason::NoHub.into());
        }
        let message = RelayMessage::Get {
            v: 2,
            by: RelayGetBy::Locator {
                kind: RELAY_LOCATOR_KIND.to_owned(),
                target: unlock.locator(),
            },
        };
        let mut reached = false;
        let mut failure = BackupReason::BackupNotFound;
        for hub in &hubs {
            let Ok(RelayMessage::Items { items, .. }) = exchange(ctx, hub, &message).await else {
                continue;
            };
            reached = true;
            for item in items.iter().filter(|item| item.kind == RELAY_LOCATOR_KIND) {
                let Some(bytes) = base64url_decode(&item.payload) else {
                    failure = BackupReason::BundleInvalid;
                    continue;
                };
                match import(
                    &bytes,
                    &unlock,
                    &DatasetRegistry::standard(),
                    &SizePolicy::default(),
                ) {
                    Ok(imported) => {
                        let friends = imported
                            .datasets
                            .get("friends")
                            .and_then(Value::as_array)
                            .map_or(0, Vec::len);
                        return Ok(BackupRestored {
                            identity_id: imported.identity_id.to_string(),
                            created_at: imported.created_at,
                            generation: imported.generation,
                            friends,
                            datasets: imported.datasets,
                        });
                    }
                    Err(error) => failure = error.into(),
                }
            }
        }
        Err(if reached {
            failure
        } else {
            BackupReason::HubUnreachable
        }
        .into())
    }

    /// where the recovery code stands in device history.
    pub async fn recovery_code(&self) -> Result<RecoveryCodeState, PeerBackupError> {
        code_state(self.ctx()).await
    }

    /// arms a new backup key, replacing any old one, and returns its recovery string once. old
    /// files and copies still open for history but can no longer recover.
    pub async fn new_recovery_code(&self) -> Result<String, PeerBackupError> {
        let ctx = self.ctx();
        let _gate = ctx.backup_gate.lock().await;
        let (text, _) = make_code(ctx).await?;
        copies::request_reconcile(ctx);
        Ok(text)
    }

    /// removes the armed backup key, so its code can no longer recover.
    pub async fn revoke_recovery_code(&self) -> Result<RecoveryCodeState, PeerBackupError> {
        let ctx = self.ctx();
        let _gate = ctx.backup_gate.lock().await;
        let state = code_state(ctx).await?;
        let key = match (&state.state, &state.key) {
            (RecoveryCodeStatus::Armed, Some(key)) if ctx.options.devices.is_some() => key,
            _ => {
                return Err(PeerBackupError::refused(
                    BackupReason::Failed,
                    "there is no recovery code to remove",
                ))
            }
        };
        ctx.change_backup(BackupChange::Revoke(key))
            .await
            .map_err(change_refusal)?;
        forget(ctx, key).await?;
        copies::request_reconcile(ctx);
        ctx.changed();
        code_state(ctx).await
    }

    /// imports a file's chat history into conversations that have none; the file must be this
    /// identity's.
    pub async fn import_file(
        &self,
        bytes: &[u8],
        code: &str,
    ) -> Result<BackupImported, PeerBackupError> {
        let ctx = self.ctx();
        let opened = open_backup(bytes, code).map_err(BackupReason::from)?;
        if opened.identity() != ctx.key() {
            return Err(PeerBackupError::refused(
                BackupReason::WrongAccount,
                "this backup belongs to another account",
            ));
        }
        ctx.queue_recovery(
            &opened.payload.device_ops,
            opened.witnesses().cloned().collect(),
        )
        .await?;
        let result =
            restore::import_chat(ctx.options.store.as_ref(), ctx.key(), opened.chat()).await?;
        if result.threads > 0 {
            ctx.changed();
        }
        Ok(BackupImported {
            scope: opened.scope,
            created_at: opened.created_at(),
            threads: result.threads,
            messages: result.messages,
            skipped: result.skipped,
        })
    }
}

const MAX_PRINTED_HUBS: usize = 8;

fn change_refusal(error: PeerError) -> PeerBackupError {
    match error {
        PeerError::DeviceChange(DeviceChangeRefusal::NotActive) => {
            BackupReason::DeviceNotActive.into()
        }
        PeerError::DeviceChange(refusal) => {
            PeerBackupError::refused(BackupReason::Failed, refusal.to_string())
        }
        error => error.into(),
    }
}

/// this device's own code first, else any armed one, else the newest.
async fn code_state(ctx: &Arc<Context>) -> Result<RecoveryCodeState, PeerBackupError> {
    let set = ctx.device_set(ctx.key()).await.ok().flatten();
    let own = load(ctx)
        .await?
        .0
        .maintenance
        .map(|maintenance| maintenance.backup_key.key);
    let entries = set
        .as_ref()
        .map(|set| set.backup.as_slice())
        .unwrap_or_default();
    let entry = entries
        .iter()
        .find(|entry| Some(&entry.key) == own.as_ref())
        .or_else(|| {
            entries
                .iter()
                .find(|entry| entry.status == BackupKeyStatus::Armed)
        })
        .or_else(|| entries.iter().max_by_key(|entry| entry.added_at.get()));
    let Some(entry) = entry else {
        return Ok(RecoveryCodeState {
            state: RecoveryCodeStatus::None,
            key: None,
            added_at: None,
            stale: false,
        });
    };
    let stale = entry.status == BackupKeyStatus::Armed
        && set.as_ref().is_some_and(|set| {
            set.devices.iter().any(|device| {
                device
                    .removed_at
                    .is_some_and(|removed| removed.get() >= entry.added_at.get())
            })
        });
    Ok(RecoveryCodeState {
        state: match entry.status {
            BackupKeyStatus::Armed => RecoveryCodeStatus::Armed,
            BackupKeyStatus::Used => RecoveryCodeStatus::Used,
            _ => RecoveryCodeStatus::Removed,
        },
        key: Some(entry.key.clone()),
        added_at: Some(entry.added_at.get()),
        stale,
    })
}

/// arms a new backup key in device history, queues the arm to the same witnesses as a removal
/// and keeps the maintenance material. the code and the seed are erased on drop; the string is
/// returned once.
async fn make_code(ctx: &Arc<Context>) -> Result<(String, BackupMaintenance), PeerBackupError> {
    let devices = ctx
        .options
        .devices
        .as_ref()
        .ok_or(BackupReason::DeviceNotActive)?;
    let mut relays = hubs(ctx).await?;
    relays.truncate(MAX_PRINTED_HUBS);
    let armed = arm_backup_key(&devices.identity, &relays, &mut BackupRng::Os)
        .map_err(BackupReason::from)?;
    let backup = Ed25519Signer::from_seed(&armed.seed);
    ctx.change_backup(BackupChange::Arm(&backup))
        .await
        .map_err(change_refusal)?;
    let text = recovery_string(&armed.code, &armed.maintenance.hubs).map_err(BackupReason::from)?;
    let (mut stored, revision) = load(ctx).await?;
    stored.maintenance = Some(StoredMaintenance::new(&armed.maintenance));
    save(ctx, &stored, revision).await?;
    ctx.changed();
    Ok((text, armed.maintenance.clone()))
}

/// forgets the stored maintenance when it is still `key`'s.
async fn forget(ctx: &Context, key: &PeerKey) -> Result<(), PeerError> {
    let (mut stored, revision) = load(ctx).await?;
    if stored
        .maintenance
        .as_ref()
        .is_none_or(|maintenance| &maintenance.backup_key.key != key)
    {
        return Ok(());
    }
    stored.maintenance = None;
    save(ctx, &stored, revision).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_reason_has_a_catalog_key() {
        let catalog = include_str!("../../../../i18n/en-US/haruspex.ftl");
        let reasons = [
            BackupReason::PrfUnavailable {
                reason: PrfUnavailable::Unknown,
            },
            BackupReason::BackupNotFound,
            BackupReason::BundleInvalid,
            BackupReason::AuthorizerNotRegistered,
            BackupReason::RulesTooNew,
            BackupReason::HubUnreachable,
            BackupReason::RecoveryCodeInvalid,
            BackupReason::BundleTooLarge,
            BackupReason::NoHub,
            BackupReason::DeviceNotActive,
            BackupReason::SnapshotChanged,
            BackupReason::WrongAccount,
            BackupReason::Failed,
        ];
        for reason in reasons {
            let key = format!("\n{} =", reason.catalog_key());
            assert!(catalog.contains(&key), "missing catalog key {key}");
        }
        for reason in [
            PrfUnavailable::NoPrfExtension,
            PrfUnavailable::UnsupportedAuthenticator,
            PrfUnavailable::SaltRejected,
            PrfUnavailable::CeremonyDenied,
        ] {
            assert!(catalog.contains(&format!("[{}]", reason.code())));
        }
    }

    #[test]
    fn reasons_serialize_as_their_code() {
        assert_eq!(
            serde_json::to_value(BackupReason::BackupNotFound).unwrap(),
            json!({ "code": "backup_not_found" })
        );
        assert_eq!(
            serde_json::to_value(BackupReason::PrfUnavailable {
                reason: PrfUnavailable::SaltRejected
            })
            .unwrap(),
            json!({ "code": "prf_unavailable", "reason": "salt_rejected" })
        );
        assert_eq!(
            BackupReason::BackupNotFound.catalog_key(),
            "backup-not-found"
        );
    }
}
