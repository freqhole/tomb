//! sibling-only sync over the peer's store and authenticated streams. the wire codec and merge
//! decisions are independent of this driver. remove the driver by omitting device sync options.

mod records;
mod session;
mod storage;
#[cfg(test)]
mod tests;

pub(in crate::peer::core) use storage::ignored_since;
pub(crate) use storage::write_chat_read;
pub(crate) use storage::write_ignored_identity;
#[cfg(feature = "backup")]
pub(crate) use storage::{backup_maintenance, write_backup_maintenance};

use std::{
    collections::HashSet,
    future::Future,
    sync::{Arc, Mutex},
};

use serde::{Deserialize, Serialize};

use crate::{
    devices::{derive_device_set, DeviceOp},
    identity::PeerKey,
    peer::Stream,
    protocol::Capabilities,
    social::{PresenceAudience, UnixMillis, MAX_UNIX_MILLIS},
    sync::{merge::SyncRecord, messages::SkewItem, notices::SyncNotice},
};

use super::super::{timers::Timer, Cancel, Context, PeerCore, PeerError, State};

const ACTIVITY_INTERVAL_MS: i64 = 10 * 60_000;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[non_exhaustive]
pub enum DevicePlatform {
    Web,
    Desktop,
    Android,
    Ios,
    Server,
    #[default]
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, zod_gen_derive::ZodSchema)]
#[non_exhaustive]
pub enum DeviceIcon {
    #[serde(rename = "laptop")]
    Laptop,
    #[serde(rename = "desktop")]
    Desktop,
    #[serde(rename = "phone")]
    Phone,
    #[serde(rename = "tablet")]
    Tablet,
    #[serde(rename = "key")]
    Key,
}

/// a private appearance or a partial edit; missing fields do not change.
#[derive(
    Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, zod_gen_derive::ZodSchema,
)]
#[serde(deny_unknown_fields)]
#[non_exhaustive]
pub struct DeviceAppearance {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<DeviceIcon>,
    /// stated only by the device itself, at its activity write; an edit carrying it is refused.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app: Option<DeviceApp>,
}

/// the app a device runs, as the device itself states it: a rust or tauri app gives its app id
/// (`net.freqhole.necropolis`), a web peer its app name and page host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, zod_gen_derive::ZodSchema)]
#[serde(deny_unknown_fields)]
#[non_exhaustive]
pub struct DeviceApp {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
}

fn bounded(text: &str, max: usize) -> bool {
    (1..=max).contains(&text.chars().count())
}

impl DeviceApp {
    pub fn new(name: impl Into<String>, host: Option<String>) -> Self {
        Self {
            name: name.into(),
            host,
        }
    }

    fn valid(&self) -> bool {
        bounded(&self.name, 64) && self.host.as_deref().is_none_or(|host| bounded(host, 256))
    }
}

impl DeviceAppearance {
    pub fn new(label: Option<String>, icon: Option<DeviceIcon>) -> Self {
        Self {
            label,
            icon,
            app: None,
        }
    }

    pub(super) fn valid(&self) -> bool {
        (self.label.is_some() || self.icon.is_some() || self.app.is_some())
            && self.label.as_deref().is_none_or(|label| bounded(label, 64))
            && self.app.as_ref().is_none_or(DeviceApp::valid)
    }
}

#[derive(Clone, Default)]
#[non_exhaustive]
pub struct PeerSyncOptions {
    pub siblings: Vec<PeerKey>,
    pub platform: DevicePlatform,
    /// the app this device runs, kept in its own private appearance for its siblings.
    pub app: Option<DeviceApp>,
}

/// a route advertised by the exact linked device that hosts the app, not an admin grant.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, zod_gen_derive::ZodSchema)]
#[non_exhaustive]
pub struct LinkedHostedApp {
    pub authority: PeerKey,
    pub app: String,
}

impl PeerSyncOptions {
    pub fn new(siblings: Vec<PeerKey>, platform: DevicePlatform) -> Self {
        Self {
            siblings,
            platform,
            app: None,
        }
    }
}

#[derive(Default)]
pub(in crate::peer::core) struct SyncState {
    connected: Mutex<HashSet<PeerKey>>,
    activity: Mutex<Option<Cancel>>,
    #[cfg(feature = "test-utils")]
    skew: Mutex<Vec<serde_json::Value>>,
}

impl Drop for SyncState {
    fn drop(&mut self) {
        if let Some(cancel) = self.activity.get_mut().unwrap().take() {
            cancel.cancel();
        }
    }
}

impl PeerCore {
    pub(in crate::peer) async fn prime_profile_sync(&self) -> Result<(), PeerError> {
        if self.inner.sync_options().is_some() {
            let rows = self.inner.capture_sync().await?;
            self.inner.queue_sync(rows);
        }
        Ok(())
    }

    pub async fn sync_devices(&self) -> Result<(), PeerError> {
        let ctx = &self.inner;
        if ctx.sync_options().is_none() {
            return Err(PeerError::Invalid("device sync is not configured"));
        }
        let result = ctx.refresh_sync().await;
        ctx.changed();
        result
    }

    /// reads the current hosted apps from one active sibling's authenticated sync session.
    /// `None` means no inventory was available, not that the sibling hosts no apps.
    pub async fn linked_hosted_apps(
        &self,
        device: &PeerKey,
    ) -> Result<Option<Vec<LinkedHostedApp>>, PeerError> {
        let ctx = &self.inner;
        ctx.ensure_hydrated().await?;
        let _changed = ctx.changed_on_return();
        let Some(apps) = ctx
            .dial_sync(device, None, true)
            .await?
            .and_then(|reply| reply.hosted_apps)
        else {
            return Ok(None);
        };
        ctx.require_sync_peer(device).await?;
        Ok(Some(
            apps.into_iter()
                .map(|app| LinkedHostedApp {
                    authority: device.clone(),
                    app,
                })
                .collect(),
        ))
    }

    pub async fn sync_notices(&self) -> Result<Vec<SyncNotice>, PeerError> {
        self.inner.read_sync_notices().await
    }

    pub async fn undo_sync_notice(&self, id: &str) -> Result<(), PeerError> {
        let row = self.inner.undo_sync(id).await?;
        self.inner.push_sync(vec![row]).await;
        self.inner.changed();
        Ok(())
    }

    #[cfg(feature = "test-utils")]
    pub(crate) async fn scenario_sync_state(&self) -> Result<serde_json::Value, PeerError> {
        let mut view = self.inner.sync_debug().await?;
        view["skew"] = serde_json::json!(*self.inner.sync.skew.lock().unwrap());
        Ok(view)
    }
}

pub(in crate::peer::core) use session::version;

impl Context {
    pub(in crate::peer::core) fn sync_options(&self) -> Option<&PeerSyncOptions> {
        self.options.devices.as_ref()?.sync.as_ref()
    }

    pub(in crate::peer::core) fn start_sync(self: &Arc<Self>) {
        if self.sync_options().is_none() {
            return;
        }
        let weak = self.weak.clone();
        self.tasks.lock().unwrap().spawn_on(
            async move {
                let Some(ctx) = weak.upgrade() else { return };
                if let Err(error) = ctx.start_sync_work().await {
                    ctx.finding("sync_failed", error);
                }
            },
            &self.runtime,
        );
    }

    async fn start_sync_work(self: &Arc<Self>) -> Result<(), PeerError> {
        self.capture_sync().await?;
        self.write_activity().await?;
        self.schedule_activity();
        self.refresh_sync().await
    }

    fn schedule_activity(self: &Arc<Self>) {
        let now = self.options.clock.now().get();
        if now >= MAX_UNIX_MILLIS - ACTIVITY_INTERVAL_MS {
            return;
        }
        let at = UnixMillis::new(now + ACTIVITY_INTERVAL_MS).expect("activity time is bounded");
        let cancel = self.schedule(at, Timer::DeviceActivity);
        *self.sync.activity.lock().unwrap() = Some(cancel);
    }

    pub(in crate::peer::core) async fn activity_tick(self: &Arc<Self>) -> Result<(), PeerError> {
        self.schedule_activity();
        let row = self.write_activity().await?;
        self.push_sync(vec![row]).await;
        Ok(())
    }

    pub(in crate::peer::core) async fn capture_local_change(&self, state: &State) {
        if self.sync_options().is_none() {
            return;
        }
        let rows = match self.capture_sync_locked(state).await {
            Ok(rows) if rows.is_empty() => return,
            Ok(rows) => rows,
            Err(error) => {
                self.finding("sync_failed", error);
                return;
            }
        };
        self.queue_sync(rows);
    }

    /// stamps and pushes committed writes no write path stamped (group records), once the
    /// caller's locks are released; a row it misses is still caught by the next session's capture.
    pub(in crate::peer::core) fn queue_capture(&self) {
        if self.sync_options().is_none() {
            return;
        }
        let weak = self.weak.clone();
        self.tasks.lock().unwrap().spawn_on(
            async move {
                if let Some(ctx) = weak.upgrade() {
                    match ctx.capture_sync().await {
                        Ok(rows) if rows.is_empty() => {}
                        Ok(rows) => ctx.push_sync(rows).await,
                        Err(error) => ctx.finding("sync_failed", error),
                    }
                }
            },
            &self.runtime,
        );
    }

    /// runs a full session with every sibling once the caller's locks are released, so device
    /// operations travel with the records that depend on them (a recovery code's armed key
    /// before the shared backup record naming it).
    #[cfg(feature = "backup")]
    pub(in crate::peer::core) fn queue_refresh(&self) {
        if self.sync_options().is_none() {
            return;
        }
        let weak = self.weak.clone();
        self.tasks.lock().unwrap().spawn_on(
            async move {
                if let Some(ctx) = weak.upgrade() {
                    if let Err(error) = ctx.refresh_sync().await {
                        ctx.finding("sync_failed", error);
                    }
                }
            },
            &self.runtime,
        );
    }

    pub(in crate::peer::core) fn queue_sync(&self, rows: Vec<SyncRecord>) {
        if rows.is_empty() || self.sync_options().is_none() {
            return;
        }
        let weak = self.weak.clone();
        self.tasks.lock().unwrap().spawn_on(
            async move {
                if let Some(ctx) = weak.upgrade() {
                    ctx.push_sync(rows).await;
                }
            },
            &self.runtime,
        );
    }

    pub(in crate::peer::core) async fn require_sync_peer(
        &self,
        peer: &PeerKey,
    ) -> Result<(), PeerError> {
        let own = self.options.signer.key();
        let valid = self.device_set(self.key()).await?.is_some_and(|set| {
            !set.retired
                && [own, peer].into_iter().all(|key| {
                    super::status(&set, key) == Some(crate::devices::DeviceStatus::Active)
                })
        });
        if peer == own || self.sync_options().is_none() || !valid {
            return Err(PeerError::Invalid("device sync counterparty is not active"));
        }
        Ok(())
    }

    pub(in crate::peer::core) async fn with_deadline<T>(
        &self,
        work: impl Future<Output = Result<T, PeerError>>,
    ) -> Result<T, PeerError> {
        let (send, wait) = tokio::sync::oneshot::channel();
        let at = UnixMillis::new((self.options.clock.now().get() + 30_000).min(MAX_UNIX_MILLIS))
            .expect("sync deadline is bounded");
        let cancel = self.options.clock.schedule(
            at,
            Box::new(move || {
                let _ = send.send(());
            }),
        );
        let result = tokio::select! {
            result = work => result,
            _ = wait => Err(PeerError::Invalid("device sync timed out")),
        };
        cancel.cancel();
        result
    }

    pub(in crate::peer::core) async fn accept_sync(
        &self,
        peer: &PeerKey,
        stream: &dyn Stream,
        version: u32,
        capabilities: &Capabilities,
    ) -> Result<(), PeerError> {
        if self.require_sync_peer(peer).await.is_err() {
            self.finding("sync_not_sibling", "device sync counterparty is not active");
            stream.close();
            return Ok(());
        }
        let inventory = capabilities.features.get(session::HOSTED_APPS_FEATURE) == Some(&1);
        let result = self
            .with_deadline(session::Session::new(self, peer, stream).answer(version, inventory))
            .await;
        stream.close();
        result?;
        self.sync.connected.lock().unwrap().insert(peer.clone());
        if !inventory {
            self.fetch_sibling_avatar(peer).await?;
        }
        Ok(())
    }

    async fn dial_sync(
        &self,
        peer: &PeerKey,
        record: Option<&SyncRecord>,
        inventory: bool,
    ) -> Result<Option<session::SyncReply>, PeerError> {
        self.require_sync_peer(peer).await?;
        let stream = match self.dial(peer).await {
            Ok(stream) => stream,
            Err(_) => {
                self.sync.connected.lock().unwrap().remove(peer);
                return Ok(None);
            }
        };
        let result = self
            .with_deadline(
                session::Session::new(self, peer, stream.as_ref()).dial(record, inventory),
            )
            .await;
        stream.close();
        let result = result?;
        if result.is_some() {
            self.sync.connected.lock().unwrap().insert(peer.clone());
            if !inventory {
                self.fetch_sibling_avatar(peer).await?;
            }
        }
        Ok(result)
    }

    pub(in crate::peer::core) async fn refresh_sync(&self) -> Result<(), PeerError> {
        let Some(options) = self.sync_options() else {
            return Ok(());
        };
        let _ = self.capture_sync().await?;
        let active = self.active_devices(self.key()).await?;
        let mut refs: HashSet<_> = options.siblings.iter().cloned().chain(active).collect();
        refs.remove(self.options.signer.key());
        let mut failure = None;
        let mut connected = false;
        for peer in refs {
            if self.require_sync_peer(&peer).await.is_ok() {
                match self.dial_sync(&peer, None, false).await {
                    Ok(result) => connected |= result.is_some(),
                    Err(error) => {
                        failure.get_or_insert(error);
                    }
                }
            }
        }
        if !connected {
            if let Some(error) = failure {
                return Err(error);
            }
        }
        Ok(())
    }

    async fn push_sync(&self, records: Vec<SyncRecord>) {
        let siblings = self.sync.connected.lock().unwrap().clone();
        for record in &records {
            for peer in &siblings {
                if self.require_sync_peer(peer).await.is_ok() {
                    if let Err(error) = self.dial_sync(peer, Some(record), false).await {
                        self.finding("sync_failed", error);
                    }
                } else {
                    self.sync.connected.lock().unwrap().remove(peer);
                }
            }
        }
    }

    async fn admit_sync_ops(&self, peer: &PeerKey, ops: Vec<DeviceOp>) -> Result<(), PeerError> {
        let _gate = self.directory.gate.lock().await;
        self.require_sync_peer(peer).await?;
        let store = self
            .options
            .devices
            .as_ref()
            .expect("sync requires devices");
        let mut held = store.ops.list(self.key()).await?;
        let retained = held.len();
        let mut ids: HashSet<_> = held.iter().map(|op| op.id.clone()).collect();
        held.extend(
            ops.into_iter().filter(|op| {
                crate::devices::proves_op(self.key(), op) && ids.insert(op.id.clone())
            }),
        );
        let next = derive_device_set(self.key(), &held)?;
        let admitted: Vec<_> = held
            .drain(retained..)
            .filter(|op| !next.rejected.iter().any(|entry| entry.id == op.id))
            .collect();
        self.keep_authority(self.key(), &admitted).await?;
        if self.network_stopped.is_cancelled() {
            return Err(PeerError::Invalid("peer networking is stopped"));
        }
        Ok(())
    }

    fn sync_skew(&self, peer: &PeerKey, items: Vec<SkewItem>, reported_by_sibling: bool) {
        for item in items {
            self.finding(
                "sync_clock_skew",
                format!(
                    "device {peer:?} clock is {} ms ahead for {:?} {}",
                    item.ahead, item.item.kind, item.item.id,
                ),
            );
            #[cfg(feature = "test-utils")]
            {
                self.sync.skew.lock().unwrap().push(serde_json::json!({
                    "peer": peer, "reportedBySibling": reported_by_sibling, "kind": item.item.kind,
                    "id": item.item.id, "ahead": item.ahead,
                }));
            }
            #[cfg(not(feature = "test-utils"))]
            let _ = reported_by_sibling;
        }
    }
}

fn audience_text(audience: PresenceAudience) -> &'static str {
    match audience {
        PresenceAudience::Nobody => "nobody",
        PresenceAudience::Friends => "friends",
        PresenceAudience::Everyone => "everyone",
    }
}
