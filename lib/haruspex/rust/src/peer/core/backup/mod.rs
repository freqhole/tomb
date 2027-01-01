//! the `peer.backup` facade: the recovery code, `.haruspex-backup` files and their app copies
//! (`copies`), restore from a file (`restore`) and the saved people waiting to confirm
//! (`people`). the sealed file comes from `crate::backup`; a relay hub holds a copy as
//! `haruspex:backup` at the code's locator.

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use zod_gen_derive::ZodSchema;

use crate::{
    backup::{
        arm_backup_key, recovery_string, BackupError, BackupMaintenance, BackupRng, BackupScope,
        SealedBackupKey,
    },
    devices::BackupKeyStatus,
    identity::{
        signing::{base64url_decode, base64url_encode},
        Ed25519Signer, PeerKey,
    },
    protocol::RelayMessage,
    record::RecordLimits,
    social::{OpaqueSocialRecord, RecordId},
};

use super::{
    devices::{sync, BackupChange, DeviceChangeRefusal},
    relay::used_app_relay_keys as hubs,
    Context, PeerCore, PeerError,
};

mod copies;
mod export;
mod people;
mod restore;
pub use copies::{BackupCopies, BackupCopy, BackupCopyChanged, BackupCopyFound, BackupCopyState};
pub use export::{BackupExportSummary, BackupFile, ExportAvatar};
pub use people::WaitingPeople;
pub use restore::{
    open_backup, preview_backup, recover_from_backup, BackupPreview, ChatImport, OpenedBackup,
    Recovered, RestoreRefusal, RestoreRefused,
};

const STATE_KIND: &str = "backup_state";
const STATE_ID: &str = "local";
/// the state keeps the maintenance material and the app copies; larger than the default limits.
const STATE_LIMITS: RecordLimits = RecordLimits::new(256 * 1024, 8);
const SUITE: &str = "key-1";
const SLOT: &str = "bundle";
/// a weekly refresh stays ahead of even a viewer's 30-day retention.
const REFRESH_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const TTL_MS: u64 = 90 * 24 * 60 * 60 * 1000;

/// why a backup step did not happen; `code()` is stable and names a catalog key.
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

/// why a passkey gave no PRF result; the passkey port reports these.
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

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Stored {
    /// the armed backup key's maintenance material: export seals files under its wrap key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    maintenance: Option<StoredMaintenance>,
    /// the apps chosen to keep a copy of the backup file, and those still being removed.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    copies: Vec<copies::StoredCopy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    copies_armed_at: Option<i64>,
    /// the shared maintenance record's generation and backup key; `maintenance` at
    /// `None` with a generation is a revocation at that generation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    maintenance_generation: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    maintenance_key: Option<PeerKey>,
}

/// the private sibling-only backup maintenance record: the twin of the TypeScript
/// `backupMaintenanceValue`, synced whole between this identity's devices.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct SharedMaintenance {
    record_version: u32,
    generation: u64,
    backup_key: PeerKey,
    maintenance: Option<StoredMaintenance>,
    copies: Vec<copies::StoredCopy>,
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

async fn load(ctx: &Context) -> Result<(Stored, Option<u64>), PeerError> {
    let id = RecordId::new(STATE_ID).map_err(PeerError::Invalid)?;
    let mut tx = ctx.options.store.begin().await?;
    let read = async {
        let row = tx.load_opaque(STATE_KIND, &id, STATE_LIMITS).await?;
        let shared = sync::backup_maintenance(tx.as_mut()).await?;
        Ok::<_, PeerError>((row, shared))
    }
    .await;
    tx.rollback().await;
    let (row, shared) = read?;
    let revision = row.as_ref().map(|row| row.revision);
    let mut stored: Stored = row
        .filter(|row| row.deleted_at.is_none())
        .and_then(|row| serde_json::from_value(row.value).ok())
        .unwrap_or_default();
    match shared.and_then(|value| serde_json::from_value::<SharedMaintenance>(value).ok()) {
        Some(shared) => {
            // the shared record is what every sibling maintains; the reasons stay this device's.
            stored.maintenance_generation = Some(shared.generation);
            stored.maintenance_key = Some(shared.backup_key);
            let local = std::mem::replace(&mut stored.copies, shared.copies);
            copies::keep_reasons(&mut stored.copies, &local);
            stored.maintenance = shared.maintenance;
        }
        None => {
            if let Some(maintenance) = stored.maintenance.as_mut() {
                // maintenance kept before the shared record starts it at generation 1.
                stored.maintenance_generation.get_or_insert(1);
                stored
                    .maintenance_key
                    .get_or_insert_with(|| maintenance.backup_key.key.clone());
                maintenance
                    .write_seed
                    .get_or_insert_with(|| base64url_encode(&BackupRng::Os.draw::<32>()));
                if copies::armed(ctx, &stored).await.is_some() {
                    if let Some(value) = shared_value(&stored)? {
                        let mut tx = ctx.options.store.begin().await?;
                        match sync::write_backup_maintenance(
                            tx.as_mut(),
                            value,
                            ctx.options.clock.now(),
                        )
                        .await
                        {
                            Ok(wrote) => {
                                tx.commit().await?;
                                if wrote {
                                    ctx.queue_refresh();
                                }
                            }
                            Err(error) => {
                                tx.rollback().await;
                                return Err(error);
                            }
                        }
                    }
                }
            }
        }
    }
    Ok((stored, revision))
}

/// the shared record's value for `stored`; `None` before any recovery code, or while a code
/// made before app copies has no write key yet.
fn shared_value(stored: &Stored) -> Result<Option<serde_json::Value>, PeerError> {
    let (Some(generation), Some(backup_key)) = (
        stored.maintenance_generation,
        stored.maintenance_key.clone(),
    ) else {
        return Ok(None);
    };
    if stored
        .maintenance
        .as_ref()
        .is_some_and(|maintenance| maintenance.write_seed.is_none())
    {
        return Ok(None);
    }
    let mut value = serde_json::to_value(SharedMaintenance {
        record_version: 1,
        generation,
        backup_key,
        maintenance: stored.maintenance.clone(),
        copies: stored
            .copies
            .iter()
            .map(copies::StoredCopy::shared)
            .collect(),
    })?;
    if let Some(copies) = value["copies"].as_array_mut() {
        // the same order and bound the record's merge keeps.
        copies.sort_by(|left, right| left["app"].as_str().cmp(&right["app"].as_str()));
        crate::sync::merge::prune_backup_copies(copies);
    }
    Ok(Some(value))
}

/// writes `stored` if nobody wrote since `revision`, with the shared record in the same
/// transaction; a lost race is an error. maintenance whose code is no longer armed is dropped.
async fn save(ctx: &Context, stored: &Stored, revision: Option<u64>) -> Result<u64, PeerError> {
    let mut stored = stored.clone();
    if ctx.options.devices.is_some()
        && stored.maintenance.is_some()
        && copies::armed(ctx, &stored).await.is_none()
    {
        if let Some(maintenance) = stored.maintenance.take() {
            stored.maintenance_generation.get_or_insert(1);
            stored.maintenance_key = Some(maintenance.backup_key.key);
        }
    }
    let shared = shared_value(&stored)?;
    let id = RecordId::new(STATE_ID).map_err(PeerError::Invalid)?;
    let now = ctx.options.clock.now();
    let next = revision.map_or(0, |revision| revision + 1);
    let row = OpaqueSocialRecord::new(
        STATE_KIND.into(),
        id.clone(),
        next,
        now.get(),
        None,
        1,
        serde_json::to_value(&stored)?,
    )
    .map_err(PeerError::Invalid)?;
    let mut tx = ctx.options.store.begin().await?;
    let written = async {
        tx.compare_exchange_opaque(STATE_KIND, &id, revision, row, STATE_LIMITS)
            .await?;
        let wrote = match shared {
            Some(value) => sync::write_backup_maintenance(tx.as_mut(), value, now).await?,
            None => false,
        };
        Ok::<_, PeerError>(wrote)
    }
    .await;
    match written {
        Ok(wrote) => {
            tx.commit().await?;
            if wrote {
                // a full session, so siblings admit the armed key before the record naming it.
                ctx.queue_refresh();
            }
        }
        Err(error) => {
            tx.rollback().await;
            return Err(error);
        }
    }
    Ok(next)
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

/// erase: erasing one device leaves the copies on for the others to maintain, so nothing
/// is retracted. deleting the account (`everything`) takes every copy down and records a sticky
/// revocation (no maintenance at this generation) so no device puts one back. one entry per
/// hub, with the reason it did not answer.
pub(super) async fn retract_for_erase(
    ctx: &Context,
    everything: bool,
) -> Result<Vec<(PeerKey, Option<BackupReason>)>, PeerError> {
    let _gate = ctx.backup_gate.lock().await;
    if !everything {
        return Ok(Vec::new());
    }
    let (mut stored, revision) = load(ctx).await?;
    let results = copies::retract_every(ctx, &mut stored.copies).await;
    if stored.maintenance.is_some() || !stored.copies.is_empty() {
        stored.maintenance_generation.get_or_insert(1);
        stored.maintenance = None;
        save(ctx, &stored, revision).await?;
    }
    Ok(results)
}

/// starts the hourly copy check; called once as the peer opens.
pub(super) fn start(ctx: &Arc<Context>) {
    copies::start(ctx);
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

    /// restored friends and joined apps still waiting for their own confirmation; they
    /// are not friends or joined apps yet. test-only until a flow spec gives the waiting state a
    /// public read in both runtimes.
    #[cfg(feature = "test-utils")]
    pub async fn waiting_people(&self) -> Result<WaitingPeople, PeerError> {
        self.ctx().waiting_people().await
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
        if ctx.own_recovery(&opened.payload.device_ops).await.is_some() {
            ctx.import_people(&opened).await?;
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
    stored.maintenance_generation = Some(stored.maintenance_generation.unwrap_or(0) + 1);
    stored.maintenance_key = Some(armed.maintenance.backup_key.key.clone());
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
    stored.maintenance_generation.get_or_insert(1);
    stored.maintenance_key = Some(key.clone());
    save(ctx, &stored, revision).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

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
