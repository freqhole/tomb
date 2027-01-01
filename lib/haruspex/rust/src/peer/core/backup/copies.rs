//! app copies of the backup file (docs/haruspex-backup-file-spec.md, "saving copies and choosing
//! apps"): each app offering a relay hub gets its own off-by-default
//! switch. switching on puts exactly the sealed bytes of one small snapshot at the recovery
//! code's locator in that app's relay hub; switching off retracts that copy and shows "removing"
//! until the hub answers. a new code moves every copy to its new locator and write key, and the
//! old copies are retracted. the recovery string's printed hubs find a copy again.

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use zod_gen_derive::ZodSchema;

use crate::{
    backup::{parse_recovery_string, BackupScope, WriteKey},
    devices::BackupKeyStatus,
    identity::{
        signing::{base64url_decode, base64url_encode},
        PeerKey,
    },
    protocol::{RelayAckReason, RelayAckResult, RelayGetBy, RelayMessage, RELAY_LOCATOR_KIND},
    relay::relay_header_aad,
};

use super::{
    super::{relay::app_relays_in_use, Context, PeerError},
    exchange, export, hubs, load, make_code, open_backup, save, BackupReason, PeerBackup,
    PeerBackupError, Stored, StoredMaintenance, SLOT, SUITE, TTL_MS,
};

const CHECK_MS: i64 = 60 * 60 * 1000;

/// one app's switch as stored: `on` is the person's choice and `switched_at` when it last changed,
/// so a later change wins on every device; `placed` are the copies still held (or maybe
/// held) at a relay hub, the current code's first. a switched-off copy stays listed after its
/// copies are removed, so an older "on" from a stale device cannot bring it back.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct StoredCopy {
    app: String,
    hub: PeerKey,
    on: bool,
    switched_at: i64,
    #[serde(default)]
    placed: Vec<Placed>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reason: Option<BackupReason>,
}

impl StoredCopy {
    /// the copy as the shared record carries it: the reason stays on this device.
    pub(super) fn shared(&self) -> Self {
        Self {
            reason: None,
            ..self.clone()
        }
    }

    /// records the person's switch at `now`, after any change this device already knows of.
    fn switch(&mut self, on: bool, now: i64) {
        if self.on != on {
            self.on = on;
            self.switched_at = now.max(self.switched_at.saturating_add(1));
        }
    }

    /// switched off with nothing left to remove.
    fn spent(&self) -> bool {
        !self.on && self.placed.is_empty()
    }
}

/// keeps this device's last reason for each app the shared record still lists.
pub(super) fn keep_reasons(copies: &mut [StoredCopy], local: &[StoredCopy]) {
    for copy in copies {
        copy.reason = local
            .iter()
            .find(|held| held.app == copy.app)
            .and_then(|held| held.reason.clone());
    }
}

/// takes every copy down for good (deleting the account): each switch goes off now, then every
/// copy still held is retracted; one entry per placement, with the reason it did not answer.
pub(super) async fn retract_every(
    ctx: &Context,
    copies: &mut [StoredCopy],
) -> Vec<(PeerKey, Option<BackupReason>)> {
    let now = ctx.options.clock.now().get();
    let mut results = Vec::new();
    for copy in copies {
        copy.switch(false, now);
        for placed in &mut copy.placed {
            let failed = retract(ctx, &copy.hub, placed, copy.switched_at)
                .await
                .err();
            results.push((copy.hub.clone(), failed));
        }
        copy.placed.clear();
    }
    results
}

/// a copy at `locator`, signed by `write_seed` (base64url); `seq` is the last one used, so a
/// retry or a retract never reuses it.
#[derive(Clone, Serialize, Deserialize)]
struct Placed {
    locator: String,
    write_seed: String,
    seq: u64,
    bound: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    saved_at: Option<i64>,
    /// the saved snapshot's content digest; older stored rows called it `fingerprint`.
    #[serde(
        default,
        alias = "fingerprint",
        skip_serializing_if = "Option::is_none"
    )]
    digest: Option<String>,
}

impl std::fmt::Debug for Placed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Placed")
            .field("locator", &self.locator)
            .field("seq", &self.seq)
            .field("saved_at", &self.saved_at)
            .finish_non_exhaustive()
    }
}

impl Placed {
    /// the copy's write key, which signs put and retract proofs.
    fn signer(&self) -> Option<WriteKey> {
        let seed: [u8; 32] = base64url_decode(&self.write_seed)?.try_into().ok()?;
        Some(WriteKey::from_seed(seed))
    }
}

/// where one app's copy stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[non_exhaustive]
pub enum BackupCopyState {
    /// the switch is off and nothing is left to remove.
    #[serde(rename = "off")]
    Off,
    /// on, and the current copy is not confirmed yet.
    #[serde(rename = "saving")]
    Saving,
    /// on, and the hub confirmed the current copy.
    #[serde(rename = "saved")]
    Saved,
    /// off (or moved to a new code), and the hub has not confirmed the old copy is gone.
    #[serde(rename = "removing")]
    Removing,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ZodSchema)]
#[non_exhaustive]
pub struct BackupCopy {
    pub app: String,
    pub hub: PeerKey,
    pub state: BackupCopyState,
    /// when the hub last confirmed the current copy.
    #[serde(rename = "savedAt")]
    pub saved_at: Option<i64>,
    pub reason: Option<BackupReason>,
}

/// every app offering a relay hub with its switch, and whether the recovery code still finds a
/// copy. `codeStale`: apps are selected, but none of the hubs printed in the code is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ZodSchema)]
#[non_exhaustive]
pub struct BackupCopies {
    pub copies: Vec<BackupCopy>,
    #[serde(rename = "codeStale")]
    pub code_stale: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ZodSchema)]
#[non_exhaustive]
pub struct BackupCopyChanged {
    /// shown once, when switching on had to make the first recovery code.
    #[serde(rename = "recoveryCode")]
    pub recovery_code: Option<String>,
    pub copies: BackupCopies,
}

/// a copy found with a recovery code: the sealed file's bytes, which the code opens.
#[non_exhaustive]
pub struct BackupCopyFound {
    pub bytes: Vec<u8>,
    pub hub: PeerKey,
}

impl std::fmt::Debug for BackupCopyFound {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BackupCopyFound")
            .field("bytes", &self.bytes.len())
            .field("hub", &self.hub)
            .finish()
    }
}

impl PeerBackup<'_> {
    /// every app offering a relay hub with its copy switch.
    pub async fn copies(&self) -> Result<BackupCopies, PeerBackupError> {
        let ctx = self.ctx();
        let (stored, _) = load(ctx).await?;
        view(ctx, &stored).await
    }

    /// turns `app`'s copy on or off, then saves or removes copies where needed. turning on with
    /// no armed recovery code makes one, returned once.
    pub async fn set_copy(
        &self,
        app: &str,
        on: bool,
    ) -> Result<BackupCopyChanged, PeerBackupError> {
        let ctx = self.ctx();
        let _gate = ctx.backup_gate.lock().await;
        let offered = offered(ctx).await?;
        let (mut stored, revision) = load(ctx).await?;
        let now = ctx.options.clock.now().get();
        let known = stored.copies.iter().position(|copy| copy.app == app);
        let hub = offered
            .iter()
            .find(|(name, _)| name == app)
            .map(|(_, hub)| hub);
        match (known, hub) {
            // a copy switched off with nothing left to remove starts again at the app's hub.
            (Some(index), Some(hub)) if on && stored.copies[index].spent() => {
                stored.copies[index].hub = hub.clone();
                stored.copies[index].switch(on, now);
            }
            (Some(index), _) if !(on && stored.copies[index].spent()) => {
                stored.copies[index].switch(on, now)
            }
            (None, Some(hub)) if on => stored.copies.push(StoredCopy {
                app: app.to_owned(),
                hub: hub.clone(),
                on,
                switched_at: now,
                placed: Vec::new(),
                reason: None,
            }),
            (None, Some(_)) => return changed(ctx, &stored, None).await,
            _ => {
                return Err(PeerBackupError::refused(
                    BackupReason::NoHub,
                    "this app does not offer to keep a backup",
                ))
            }
        }
        save(ctx, &stored, revision).await?;
        let mut recovery_code = None;
        if on && armed(ctx, &stored).await.is_none() {
            recovery_code = Some(make_code(ctx).await?.0);
        }
        reconcile(ctx).await?;
        arm(ctx, false).await?;
        let (stored, _) = load(ctx).await?;
        changed(ctx, &stored, recovery_code).await
    }

    /// saves changed or week-old copies and retries removals.
    pub async fn refresh_copies(&self) -> Result<BackupCopies, PeerBackupError> {
        let ctx = self.ctx();
        let _gate = ctx.backup_gate.lock().await;
        reconcile(ctx).await?;
        arm(ctx, false).await?;
        let (stored, _) = load(ctx).await?;
        view(ctx, &stored).await
    }

    /// looks for a copy at the relay hubs printed in `code` only, and returns the first one
    /// the code opens; nothing is applied.
    pub async fn find_copy(&self, code: &str) -> Result<BackupCopyFound, PeerBackupError> {
        let ctx = self.ctx();
        let (parsed, printed) = parse_recovery_string(code).map_err(BackupReason::from)?;
        if printed.is_empty() {
            return Err(BackupReason::NoHub.into());
        }
        let message = RelayMessage::Get {
            v: 2,
            by: RelayGetBy::Locator {
                kind: RELAY_LOCATOR_KIND.to_owned(),
                target: parsed.locator(),
            },
        };
        let mut reached = false;
        let mut failure = BackupReason::BackupNotFound;
        for hub in &printed {
            let Ok(RelayMessage::Items { items, .. }) = exchange(ctx, hub, &message).await else {
                continue;
            };
            reached = true;
            for item in items.iter().filter(|item| item.kind == RELAY_LOCATOR_KIND) {
                let Some(bytes) = base64url_decode(&item.payload) else {
                    failure = BackupReason::BundleInvalid;
                    continue;
                };
                match open_backup(&bytes, code) {
                    Ok(_) => {
                        return Ok(BackupCopyFound {
                            bytes,
                            hub: hub.clone(),
                        })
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
}

pub(super) fn start(ctx: &Arc<Context>) {
    let weak = Arc::downgrade(ctx);
    ctx.tasks.lock().unwrap().spawn_on(
        async move {
            if let Some(ctx) = weak.upgrade() {
                let _gate = ctx.backup_gate.lock().await;
                if let Err(error) = arm(&ctx, true).await {
                    ctx.finding("backup_failed", error);
                }
            }
        },
        &ctx.runtime,
    );
}

pub(super) fn request_reconcile(ctx: &Arc<Context>) {
    let weak = Arc::downgrade(ctx);
    ctx.tasks.lock().unwrap().spawn_on(
        async move {
            if let Some(ctx) = weak.upgrade() {
                let _gate = ctx.backup_gate.lock().await;
                if let Err(error) = reconcile(&ctx).await {
                    ctx.finding("backup_failed", error);
                }
                if let Err(error) = arm(&ctx, false).await {
                    ctx.finding("backup_failed", error);
                }
            }
        },
        &ctx.runtime,
    );
}

pub(super) async fn arm(ctx: &Arc<Context>, restart: bool) -> Result<(), PeerError> {
    let (mut stored, revision) = load(ctx).await?;
    if stored.copies.is_empty() {
        return Ok(());
    }
    let now = ctx.options.clock.now().get();
    if !restart && stored.copies_armed_at.is_some_and(|at| at > now) {
        return Ok(());
    }
    let at = now
        .saturating_add(CHECK_MS)
        .min(crate::social::MAX_UNIX_MILLIS);
    stored.copies_armed_at = Some(at);
    save(ctx, &stored, revision).await?;
    let weak = Arc::downgrade(ctx);
    let _ = ctx.options.clock.schedule(
        crate::social::UnixMillis::new(at).map_err(PeerError::Invalid)?,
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

fn tick(
    ctx: &Arc<Context>,
    at: i64,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), PeerError>> + Send + '_>> {
    Box::pin(async move {
        let _gate = ctx.backup_gate.lock().await;
        let (mut stored, revision) = load(ctx).await?;
        if stored.copies_armed_at != Some(at) {
            return Ok(());
        }
        stored.copies_armed_at = None;
        save(ctx, &stored, revision).await?;
        if let Err(error) = reconcile(ctx).await {
            ctx.finding("backup_failed", error);
        }
        arm(ctx, false).await
    })
}

/// the apps whose relay hub this peer uses, by app name.
async fn offered(ctx: &Context) -> Result<Vec<(String, PeerKey)>, PeerError> {
    let usable = hubs(ctx).await?;
    Ok(app_relays_in_use(ctx)
        .await?
        .into_iter()
        .filter(|(_, hub)| usable.contains(hub))
        .collect())
}

/// the stored maintenance when its backup key is still armed.
pub(super) async fn armed(ctx: &Context, stored: &Stored) -> Option<StoredMaintenance> {
    let maintenance = stored.maintenance.clone()?;
    let set = ctx.device_set(ctx.key()).await.ok().flatten()?;
    set.backup
        .iter()
        .any(|entry| {
            entry.key == maintenance.backup_key.key && entry.status == BackupKeyStatus::Armed
        })
        .then_some(maintenance)
}

async fn changed(
    ctx: &Context,
    stored: &Stored,
    recovery_code: Option<String>,
) -> Result<BackupCopyChanged, PeerBackupError> {
    Ok(BackupCopyChanged {
        recovery_code,
        copies: view(ctx, stored).await?,
    })
}

async fn view(ctx: &Context, stored: &Stored) -> Result<BackupCopies, PeerBackupError> {
    let current = stored
        .maintenance
        .as_ref()
        .map(|maintenance| maintenance.locator.as_str());
    let mut copies: Vec<BackupCopy> = stored
        .copies
        .iter()
        .map(|copy| {
            let live = copy
                .placed
                .iter()
                .find(|placed| Some(placed.locator.as_str()) == current);
            let leftover = copy
                .placed
                .iter()
                .any(|placed| !copy.on || Some(placed.locator.as_str()) != current);
            let state = match (copy.on, leftover, live.and_then(|placed| placed.saved_at)) {
                (true, false, Some(_)) => BackupCopyState::Saved,
                (true, _, _) => BackupCopyState::Saving,
                (false, true, _) => BackupCopyState::Removing,
                (false, false, _) => BackupCopyState::Off,
            };
            BackupCopy {
                app: copy.app.clone(),
                hub: copy.hub.clone(),
                state,
                saved_at: live.and_then(|placed| placed.saved_at),
                reason: copy.reason.clone(),
            }
        })
        .collect();
    for (app, hub) in offered(ctx).await? {
        if !copies.iter().any(|copy| copy.app == app) {
            copies.push(BackupCopy {
                app,
                hub,
                state: BackupCopyState::Off,
                saved_at: None,
                reason: None,
            });
        }
    }
    copies.sort_by(|left, right| left.app.cmp(&right.app));
    let selected: Vec<&PeerKey> = stored
        .copies
        .iter()
        .filter(|copy| copy.on)
        .map(|copy| &copy.hub)
        .collect();
    let code_stale = stored.maintenance.as_ref().is_some_and(|maintenance| {
        !selected.is_empty() && !maintenance.hubs.iter().any(|hub| selected.contains(&hub))
    });
    Ok(BackupCopies { copies, code_stale })
}

/// puts the current snapshot at every selected app that needs it and retracts every copy no
/// longer wanted. one snapshot is sealed per pass, so every app gets exactly the same bytes.
pub(super) async fn reconcile(ctx: &Arc<Context>) -> Result<(), PeerBackupError> {
    let (mut stored, revision) = load(ctx).await?;
    let now = ctx.options.clock.now().get();
    if let Some(maintenance) = stored.maintenance.as_mut() {
        // a code made before app copies has no write key yet.
        maintenance
            .write_seed
            .get_or_insert_with(|| base64url_encode(&crate::backup::BackupRng::Os.draw::<32>()));
    }
    let maintenance = armed(ctx, &stored).await;
    let current = maintenance.as_ref().and_then(|maintenance| {
        Some((maintenance.locator.clone(), maintenance.write_seed.clone()?))
    });
    // retract first: an off switch or an old code's copy is never put again.
    for copy in &mut stored.copies {
        let mut kept = Vec::new();
        for mut placed in std::mem::take(&mut copy.placed) {
            let wanted = copy.on
                && current
                    .as_ref()
                    .is_some_and(|(locator, _)| locator == &placed.locator);
            if wanted {
                kept.push(placed);
                continue;
            }
            match retract(ctx, &copy.hub, &mut placed, copy.switched_at).await {
                Ok(()) => copy.reason = None,
                Err(reason) => {
                    copy.reason = Some(reason);
                    kept.push(placed);
                }
            }
        }
        copy.placed = kept;
    }
    if let (Some(maintenance), Some((locator, seed))) = (&maintenance, &current) {
        if stored.copies.iter().any(|copy| copy.on) {
            let selected: Vec<PeerKey> = stored
                .copies
                .iter()
                .filter(|copy| copy.on)
                .map(|copy| copy.hub.clone())
                .collect();
            let mut wrap_key = maintenance.wrap_key().ok_or(BackupReason::Failed)?;
            let sealed = export::seal(
                ctx,
                BackupScope::Small,
                &maintenance.backup_key,
                &wrap_key,
                selected,
            )
            .await;
            wrap_key.fill(0);
            let sealed = sealed
                .map(|(bytes, _, fingerprint)| (bytes, fingerprint))
                .map_err(|error| error.reason().cloned().unwrap_or(BackupReason::Failed));
            for copy in stored.copies.iter_mut() {
                if !copy.on {
                    continue;
                }
                let (bytes, fingerprint) = match &sealed {
                    Ok(sealed) => sealed,
                    Err(reason) => {
                        copy.reason = Some(reason.clone());
                        continue;
                    }
                };
                let due = copy
                    .placed
                    .iter()
                    .find(|placed| &placed.locator == locator)
                    .is_none_or(|placed| {
                        placed.saved_at.is_none_or(|saved| {
                            let age = now.saturating_sub(saved);
                            age >= super::REFRESH_MS
                                || (age >= CHECK_MS && placed.digest.as_ref() != Some(fingerprint))
                        })
                    });
                if !due {
                    continue;
                }
                if !copy.placed.iter().any(|placed| &placed.locator == locator) {
                    copy.placed.insert(
                        0,
                        Placed {
                            locator: locator.clone(),
                            write_seed: seed.clone(),
                            seq: 0,
                            bound: false,
                            saved_at: None,
                            digest: None,
                        },
                    );
                }
                let hub = copy.hub.clone();
                let app = copy.app.clone();
                let switched_at = copy.switched_at;
                let placed = copy
                    .placed
                    .iter_mut()
                    .find(|placed| &placed.locator == locator)
                    .expect("inserted above");
                match put(ctx, &hub, &app, placed, bytes, now, switched_at).await {
                    Ok(Put::Saved) => {
                        placed.digest = Some(fingerprint.clone());
                        copy.reason = None;
                    }
                    Ok(Put::Quiet) => copy.reason = None,
                    Ok(Put::TakenDown) => {
                        // another device took this copy down after this switch went on; it
                        // stays off until switched on again.
                        copy.on = false;
                        copy.placed.retain(|placed| &placed.locator != locator);
                        copy.reason = None;
                    }
                    Err(reason) => copy.reason = Some(reason),
                }
            }
        }
    }
    save(ctx, &stored, revision).await?;
    ctx.changed();
    Ok(())
}

/// how one put ended when the hub answered.
enum Put {
    Saved,
    /// another device saved this copy just before; the next hourly check puts it if it differs.
    Quiet,
    /// the hub holds nothing at a slot already written above this switch's time: another device
    /// took the copy down after this "on".
    TakenDown,
}

/// the first sequence a put or retract may use: past the placement's last one and no earlier
/// than the switch's change time, so a slot's sequence tells when its last change was made. a
/// takedown after a switch-on then sits above every put that "on" signs.
fn next_seq(placed: &Placed, switched_at: i64) -> u64 {
    (placed.seq + 1).max(u64::try_from(switched_at).unwrap_or(0))
}

/// puts `bytes` at `placed`. a slot conflict naming a higher stored sequence is retried once
/// above it; a conflict with the copy taken down is never put back: the takedown
/// came after this switch went on, or the put would have been above it.
async fn put(
    ctx: &Context,
    hub: &PeerKey,
    app: &str,
    placed: &mut Placed,
    bytes: &[u8],
    now: i64,
    switched_at: i64,
) -> Result<Put, BackupReason> {
    let control = placed.signer().ok_or(BackupReason::Failed)?;
    let mut retried = false;
    loop {
        let before = placed.seq;
        let seq = next_seq(placed, switched_at);
        placed.seq = seq;
        let header = relay_header_aad(SUITE, RELAY_LOCATOR_KIND, &placed.locator, Some(SLOT));
        let proof = control
            .put_proof(hub, &header, bytes, seq, !placed.bound)
            .ok_or(BackupReason::Failed)?;
        let message = RelayMessage::Put {
            v: 2,
            kind: RELAY_LOCATOR_KIND.to_owned(),
            target: placed.locator.clone(),
            payload: base64url_encode(bytes),
            suite: Some(SUITE.to_owned()),
            ttl_ms: Some(TTL_MS),
            slot: Some(SLOT.to_owned()),
            app: Some(app.to_owned()),
            proof: Some(proof),
            admission: None,
        };
        let reply = exchange(ctx, hub, &message).await;
        let Ok(RelayMessage::Ack {
            result,
            reason,
            stored_seq,
            taken_down,
            ..
        }) = reply
        else {
            placed.seq = before;
            return Err(reply.err().unwrap_or(BackupReason::HubUnreachable));
        };
        if let RelayAckResult::Stored | RelayAckResult::Duplicate = result {
            placed.bound = true;
            placed.saved_at = Some(now);
            return Ok(Put::Saved);
        }
        // a sequence the hub did not take is not kept, so a later retry cannot outrun a
        // sibling's takedown and put the copy back.
        placed.seq = before;
        match (reason, stored_seq) {
            (Some(RelayAckReason::TooLarge | RelayAckReason::QuotaBytes), _) => {
                return Err(BackupReason::BundleTooLarge)
            }
            (Some(RelayAckReason::SlotConflict), Some(stored)) => {
                if taken_down == Some(true) {
                    return Ok(Put::TakenDown);
                }
                if !retried && stored >= seq {
                    placed.seq = stored;
                    retried = true;
                    continue;
                }
            }
            (Some(RelayAckReason::RateLimited), _) if retried => return Ok(Put::Quiet),
            _ => {}
        }
        ctx.finding(
            "backup_refused",
            format!("a hub refused the backup copy: {reason:?}"),
        );
        return Err(BackupReason::HubUnreachable);
    }
}

async fn retract(
    ctx: &Context,
    hub: &PeerKey,
    placed: &mut Placed,
    switched_at: i64,
) -> Result<(), BackupReason> {
    let control = placed.signer().ok_or(BackupReason::Failed)?;
    let seq = next_seq(placed, switched_at);
    placed.seq = seq;
    let proof = control
        .retract_proof(hub, &placed.locator, seq)
        .ok_or(BackupReason::Failed)?;
    let message = RelayMessage::Retract {
        v: 2,
        ids: None,
        kind: Some(RELAY_LOCATOR_KIND.to_owned()),
        slot: Some(SLOT.to_owned()),
        target: Some(placed.locator.clone()),
        proof: Some(proof),
    };
    match exchange(ctx, hub, &message).await? {
        RelayMessage::Removed { .. } => Ok(()),
        _ => Err(BackupReason::HubUnreachable),
    }
}
