//! a device and its sealed threads: create a thread, add and remove devices, rotate keys, re-key
//! to a new suite, seal and open. the only file that talks to openmls.
//!
//! `now` is always a parameter, and every lifetime (tickets, leaves) is made from and checked
//! against it, never the system clock; randomness comes from the crypto provider (the one adapter
//! that owns it). the caller delivers what an operation returns: a commit to the other members
//! and a welcome to the devices that were added. the poc methods merge a commit as soon as it is
//! made (a single committer); the manager stages one (`stage_commit`) and merges it on its first
//! ack or when an item built on it arrives.

use openmls::framing::errors::{MessageDecryptionError, SecretTreeError};
use openmls::prelude::{
    tls_codec::{Deserialize as _, Serialize as _},
    *,
};
use openmls_basic_credential::SignatureKeyPair;
use openmls_rust_crypto::OpenMlsRustCrypto;
use openmls_traits::storage::StorageProvider as _;
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, fmt};
use zeroize::Zeroize;

use super::credential;
use super::error::SealError;
use super::model::{hex, unhex, DeviceRef, Envelope, EnvelopeKind, Opened, ThreadMeta, Ticket};
use super::rotation::{plan_rotation, RotationPlan, RotationPolicy};
use super::suite::{self, SuiteInfo, LIBRARY};

/// how many past epochs a device keeps keys for, so a message that arrives after a commit can
/// still be read. every extra epoch widens the window in which a stolen device reads old messages.
pub const RETENTION_EPOCHS: usize = 2;
/// application messages are padded to a multiple of this, so a relay sees size buckets.
const PADDING: usize = 128;
/// the content type of the notice sent on an old thread when it moves to a new one.
pub const REKEY_CONTENT_TYPE: &str = "haruspex:seal-rekey";
const META_PREFIX: &[u8] = b"haruspex-seal/thread/";
const REVERTED_PREFIX: &[u8] = b"haruspex-seal/reverted/";
const MAX_CONTENT_TYPE_BYTES: usize = 64;

fn welcome_wins(
    current_lineage: &[String],
    welcome_lineage: &[[u8; 32]],
    current_epoch: u64,
    welcome_epoch: u64,
) -> bool {
    let current: Vec<[u8; 32]> = current_lineage
        .iter()
        .filter_map(|state| unhex(state)?.try_into().ok())
        .collect();
    if current.iter().any(|state| welcome_lineage.contains(state)) {
        for (old, new) in current.iter().zip(welcome_lineage) {
            if old != new {
                return new < old;
            }
        }
        return welcome_lineage.len() > current.len();
    }
    welcome_epoch > current_epoch
}

pub struct Device {
    provider: OpenMlsRustCrypto,
    signer: SignatureKeyPair,
    credential: CredentialWithKey,
    me: DeviceRef,
    /// past epochs kept for threads this device creates or joins from now on.
    retention: usize,
}

/// prior values for only the storage entries changed by one merged commit.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct MergeRecord {
    pub(super) device: DeviceRef,
    pub(super) thread: Vec<u8>,
    pub(super) from_epoch: u64,
    pub(super) to_epoch: u64,
    pub(super) entries: Vec<StorageEntry>,
}

impl fmt::Debug for MergeRecord {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("MergeRecord")
            .field("thread", &"[redacted]")
            .field("from_epoch", &self.from_epoch)
            .field("to_epoch", &self.to_epoch)
            .field("entry_count", &self.entries.len())
            .finish()
    }
}

impl Drop for MergeRecord {
    fn drop(&mut self) {
        for entry in &mut self.entries {
            entry.key.zeroize();
            if let Some(value) = &mut entry.old_value {
                value.zeroize();
            }
        }
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct StorageEntry {
    pub(super) key: Vec<u8>,
    pub(super) old_value: Option<Vec<u8>>,
}

struct StorageSnapshot(HashMap<Vec<u8>, Vec<u8>>);

impl Drop for StorageSnapshot {
    fn drop(&mut self) {
        for (mut key, mut value) in std::mem::take(&mut self.0) {
            key.zeroize();
            value.zeroize();
        }
    }
}

/// a commit this device made and has not merged: the group waits in the library's pending state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Staged {
    pub commit: Envelope,
    /// for the devices it adds, when it adds any.
    pub welcome: Option<Envelope>,
}

/// one of this device's own tickets: what the manager publishes and later checks is still held.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct OwnTicket {
    pub ticket: Ticket,
    pub hash: Vec<u8>,
    pub last_resort: bool,
    pub not_after_ms: u64,
}

/// a ticket of another device that passed the checks of contracts 3.4.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct CheckedTicket {
    pub hash: Vec<u8>,
    pub last_resort: bool,
    pub not_after_ms: u64,
}

/// a key package lifetime may start this much before `now`, for the clocks of other devices.
const LIFETIME_MARGIN_S: u64 = 3600;

/// the commit goes to existing members, or is absent when the creator is alone; the welcome goes
/// to the new members.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct Added {
    pub commit: Option<Envelope>,
    pub welcome: Envelope,
}

/// what a re-key produces: the notice goes on the old thread, the welcome to every device on the new one.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct Rekeyed {
    pub notice: Envelope,
    pub welcome: Envelope,
}

fn crypto(error: impl std::fmt::Display) -> SealError {
    SealError::Crypto(error.to_string())
}

impl Device {
    /// a device whose mls signature key is the given ed25519 device key (the credential names it).
    pub fn from_seed(seed: &[u8; 32], identity: &str) -> Result<Self, SealError> {
        let public = ed25519_dalek::SigningKey::from_bytes(seed)
            .verifying_key()
            .to_bytes()
            .to_vec();
        let me = DeviceRef::new(identity, credential::device_string(&public));
        let signer =
            SignatureKeyPair::from_raw(SignatureScheme::ED25519, seed.to_vec(), public.clone());
        let credential = CredentialWithKey {
            credential: BasicCredential::new(credential::encode(&me)).into(),
            signature_key: public.into(),
        };
        Ok(Self {
            provider: OpenMlsRustCrypto::default(),
            signer,
            credential,
            me,
            retention: RETENTION_EPOCHS,
        })
    }

    pub(super) fn with_retention(mut self, epochs: usize) -> Self {
        self.retention = epochs;
        self
    }

    pub fn device_ref(&self) -> &DeviceRef {
        &self.me
    }

    pub fn thread_meta(&self, thread: &[u8]) -> Option<ThreadMeta> {
        let values = self.provider.storage().values.read().expect("storage lock");
        ThreadMeta::from_text(thread, values.get(&meta_key(thread))?)
    }

    /// every thread this device knows, newest suite generation first is the caller's concern.
    pub fn threads(&self) -> Vec<ThreadMeta> {
        let values = self.provider.storage().values.read().expect("storage lock");
        values
            .iter()
            .filter_map(|(key, value)| ThreadMeta::from_text(key.strip_prefix(META_PREFIX)?, value))
            .collect()
    }

    pub fn plan(
        &self,
        thread: &[u8],
        policy: &RotationPolicy,
        now: u64,
    ) -> Result<RotationPlan, SealError> {
        let meta = self.thread_meta(thread).ok_or(SealError::UnknownThread)?;
        Ok(plan_rotation(&meta, policy, LIBRARY, now))
    }

    /// a ticket: a prepared key for adding this device to a thread of `suite` while it is offline.
    /// its lifetime starts at `now` (milliseconds) and lasts `TICKET_LIFETIME_MS`.
    pub fn ticket(&self, suite: &str, now: u64) -> Result<Ticket, SealError> {
        Ok(self
            .own_ticket(suite, false, now, TICKET_LIFETIME_MS)?
            .ticket)
    }

    /// a ticket whose lifetime starts at `now` (both in milliseconds); a last resort ticket is
    /// marked by the library and stays usable after a join.
    pub(super) fn own_ticket(
        &self,
        suite: &str,
        last_resort: bool,
        now: u64,
        lifetime_ms: u64,
    ) -> Result<OwnTicket, SealError> {
        let info = suite::creatable(suite)?;
        let lifetime = lifetime_from(now, lifetime_ms);
        let mut builder = KeyPackage::builder().key_package_lifetime(lifetime);
        if last_resort {
            builder = builder.mark_as_last_resort();
        }
        let bundle = builder
            .build(
                info.ciphersuite,
                &self.provider,
                &self.signer,
                self.credential.clone(),
            )
            .map_err(crypto)?;
        let package = bundle.key_package();
        Ok(OwnTicket {
            ticket: Ticket::new(info.id, package.tls_serialize_detached().map_err(crypto)?),
            hash: package
                .hash_ref(self.provider.crypto())
                .map_err(crypto)?
                .tls_serialize_detached()
                .map_err(crypto)?,
            last_resort,
            not_after_ms: lifetime.not_after().saturating_mul(1000),
        })
    }

    /// whether the private half of one of this device's tickets is still held (a join consumes
    /// a normal ticket).
    pub(super) fn holds_ticket(&self, hash: &[u8]) -> bool {
        let Ok(hash) = KeyPackageRef::tls_deserialize_exact(hash) else {
            return false;
        };
        matches!(
            self.provider
                .storage()
                .key_package::<KeyPackageRef, KeyPackageBundle>(&hash),
            Ok(Some(_))
        )
    }

    /// the tickets (hashes) a welcome names, read without opening it.
    pub(super) fn welcome_tickets(&self, envelope: &Envelope) -> Vec<Vec<u8>> {
        let Ok(message) = MlsMessageIn::tls_deserialize_exact(&envelope.body) else {
            return Vec::new();
        };
        let MlsMessageBodyIn::Welcome(welcome) = message.extract() else {
            return Vec::new();
        };
        welcome
            .secrets()
            .iter()
            .filter_map(|secret| secret.new_member().tls_serialize_detached().ok())
            .collect()
    }

    /// deletes the private half of one of this device's tickets, so nothing can join with it.
    pub(super) fn drop_ticket(&self, hash: &[u8]) {
        if let Ok(hash) = KeyPackageRef::tls_deserialize_exact(hash) {
            let _ = self.provider.storage().delete_key_package(&hash);
        }
    }

    /// checks a ticket of another device: well formed, signed and naming a device in `allowed`.
    /// `None` when its lifetime does not cover `now` (dropped, not an error: contracts 3.4).
    pub(super) fn check_ticket(
        &self,
        ticket: &Ticket,
        allowed: &[DeviceRef],
        now: u64,
    ) -> Result<Option<CheckedTicket>, SealError> {
        suite::lookup(&ticket.suite)?;
        let package = match self.package(ticket, &ticket.suite, allowed, self.policy(now)) {
            Ok(package) => package,
            // the library folds a lifetime failure into its other refusals; a ticket that passes
            // without the lifetime check failed only on its lifetime
            Err(SealError::Tampered) => {
                self.package(ticket, &ticket.suite, allowed, LeafNodeLifetimePolicy::Skip)?;
                return Ok(None);
            }
            Err(error) => return Err(error),
        };
        Ok(Some(CheckedTicket {
            hash: package
                .hash_ref(self.provider.crypto())
                .map_err(crypto)?
                .tls_serialize_detached()
                .map_err(crypto)?,
            last_resort: package.last_resort(),
            not_after_ms: package.life_time().not_after().saturating_mul(1000),
        }))
    }

    /// random bytes from the crypto provider (the manager's unseeded source).
    pub(super) fn random16(&self) -> Result<[u8; 16], SealError> {
        self.provider.rand().random_array().map_err(crypto)
    }

    /// the devices in a thread this device is still a member of.
    pub(super) fn members(&self, thread: &[u8]) -> Result<Vec<DeviceRef>, SealError> {
        let (group, _) = self.active(thread)?;
        Ok(group
            .members()
            .filter_map(|member| {
                credential::device_of(&member.credential, &member.signature_key).ok()
            })
            .collect())
    }

    pub(super) fn epoch(&self, thread: &[u8]) -> Option<u64> {
        self.active(thread)
            .ok()
            .map(|(group, _)| group.epoch().as_u64())
    }

    /// the epoch of a commit or application envelope and whether it is a handshake, both in the
    /// clear; `None` for a welcome or bytes that do not parse.
    pub(super) fn peek(envelope: &Envelope) -> Option<(u64, bool)> {
        let protocol = MlsMessageIn::tls_deserialize_exact(&envelope.body)
            .ok()?
            .try_into_protocol_message()
            .ok()?;
        Some((
            protocol.epoch().as_u64(),
            protocol.content_type() != ContentType::Application,
        ))
    }

    pub fn create_thread(&self, suite: &str, thread: &[u8], now: u64) -> Result<(), SealError> {
        let info = suite::creatable(suite)?;
        if self.thread_meta(thread).is_some() {
            return Err(SealError::ThreadExists);
        }
        let config = MlsGroupCreateConfig::builder()
            .lifetime(lifetime_from(now, CREATOR_LEAF_LIFETIME_MS))
            .ciphersuite(info.ciphersuite)
            .use_ratchet_tree_extension(true)
            .wire_format_policy(PURE_CIPHERTEXT_WIRE_FORMAT_POLICY)
            .max_past_epochs(self.retention)
            .padding_size(PADDING)
            .build();
        MlsGroup::new_with_group_id(
            &self.provider,
            &self.signer,
            &config,
            GroupId::from_slice(thread),
            self.credential.clone(),
        )
        .map_err(crypto)?;
        self.put_meta(&ThreadMeta {
            thread: thread.to_vec(),
            suite: info.id.to_string(),
            library: LIBRARY.to_string(),
            created_at: now,
            rotated_at: now,
            superseded_by: None,
            lineage: Vec::new(),
            pending_state_id: None,
        });
        Ok(())
    }

    /// adds devices from their tickets and merges at once (the poc's single committer). every
    /// ticket must be for the thread's suite, name a device in `allowed` and be alive at `now`.
    pub fn add_devices(
        &self,
        thread: &[u8],
        tickets: &[Ticket],
        allowed: &[DeviceRef],
        now: u64,
    ) -> Result<Added, SealError> {
        if tickets.is_empty() {
            return Err(SealError::NoTicket);
        }
        let has_other_members = self.active(thread)?.0.members().count() > 1;
        let staged = self.stage_commit(thread, tickets, &[], allowed, now)?;
        self.merge_pending(thread)?;
        Ok(Added {
            commit: has_other_members.then_some(staged.commit),
            welcome: staged
                .welcome
                .ok_or_else(|| SealError::Crypto("an add made no welcome".into()))?,
        })
    }

    /// one commit that removes `removes`, adds the devices of `tickets` (a removed device may come
    /// back with a new ticket: R5's re-add) and always replaces this device's own leaf, so with
    /// nothing else it is a self-update (R2). it is left pending, not merged: `merge_own` merges
    /// it, `clear_own` drops it, and merging a commit of another member drops it too.
    pub(super) fn stage_commit(
        &self,
        thread: &[u8],
        tickets: &[Ticket],
        removes: &[DeviceRef],
        allowed: &[DeviceRef],
        now: u64,
    ) -> Result<Staged, SealError> {
        let (mut group, mut meta) = self.active(thread)?;
        let policy = self.policy(now);
        let packages = tickets
            .iter()
            .map(|ticket| self.package(ticket, &meta.suite, allowed, policy))
            .collect::<Result<Vec<_>, _>>()?;
        let indexes = removes
            .iter()
            .map(|device| {
                group
                    .members()
                    .find(|member| {
                        credential::device_of(&member.credential, &member.signature_key).as_ref()
                            == Ok(device)
                    })
                    .map(|member| member.index)
                    .ok_or_else(|| SealError::NotAllowed {
                        device: device.device.clone(),
                    })
            })
            .collect::<Result<Vec<_>, _>>()?;
        let bundle = group
            .commit_builder()
            .propose_removals(indexes)
            .propose_adds(packages)
            .force_self_update(true)
            .leaf_node_lifetime_policy(policy)
            .load_psks(self.provider.storage())
            .map_err(crypto)?
            .build(
                self.provider.rand(),
                self.provider.crypto(),
                &self.signer,
                |_| true,
            )
            .map_err(crypto)?
            .stage_commit(&self.provider)
            .map_err(crypto)?;
        let welcome_message = bundle.to_welcome_msg();
        let (commit, _, _) = bundle.into_contents();
        let commit_id = blake3::hash(&commit.tls_serialize_detached().map_err(crypto)?)
            .to_hex()
            .to_string();
        meta.pending_state_id = Some(commit_id.clone());
        self.put_meta(&meta);
        let mut commit = self.envelope(&meta, EnvelopeKind::Commit, &commit)?;
        if let Some(state_id) = meta.lineage.last().and_then(|state| unhex(state)) {
            commit.state_ids = vec![state_id
                .try_into()
                .map_err(|_| SealError::MalformedEnvelope)?];
        }
        let mut welcome = welcome_message
            .map(|welcome| self.envelope(&meta, EnvelopeKind::Welcome, &welcome))
            .transpose()?;
        if let Some(welcome) = &mut welcome {
            let mut lineage: Vec<[u8; 32]> = meta
                .lineage
                .iter()
                .filter_map(|state| unhex(state)?.try_into().ok())
                .collect();
            lineage.push(
                unhex(&commit_id)
                    .and_then(|state| state.try_into().ok())
                    .ok_or(SealError::MalformedEnvelope)?,
            );
            let from = lineage.len().saturating_sub(3);
            lineage.drain(..from);
            welcome.state_ids = lineage;
        }
        Ok(Staged { commit, welcome })
    }

    /// merges this device's pending commit; every own commit replaces its leaf, so it counts as
    /// a rotation. returns the new epoch.
    #[cfg(test)]
    pub(super) fn merge_own(&self, thread: &[u8], now: u64) -> Result<u64, SealError> {
        self.merge_own_with_record(thread, now)
            .map(|(epoch, _)| epoch)
    }

    pub(super) fn merge_own_with_record(
        &self,
        thread: &[u8],
        now: u64,
    ) -> Result<(u64, MergeRecord), SealError> {
        let from_epoch = self.epoch(thread).ok_or(SealError::UnknownThread)?;
        let before = self.storage_snapshot();
        let epoch = self.merge_pending(thread)?;
        if let Some(mut meta) = self.thread_meta(thread) {
            meta.rotated_at = now;
            self.put_meta(&meta);
        }
        Ok((epoch, self.merge_record(thread, from_epoch, epoch, before)))
    }

    fn merge_pending(&self, thread: &[u8]) -> Result<u64, SealError> {
        let (mut group, mut meta) = self.active(thread)?;
        group.merge_pending_commit(&self.provider).map_err(crypto)?;
        if let Some(state_id) = meta.pending_state_id.take() {
            meta.lineage.push(state_id);
            self.keep_lineage(&mut meta);
            self.put_meta(&meta);
        }
        self.clear_reverted(thread);
        Ok(group.epoch().as_u64())
    }

    pub(super) fn revert(&self, record: MergeRecord) -> Result<(), SealError> {
        if record.device != self.me || record.from_epoch.checked_add(1) != Some(record.to_epoch) {
            return Err(SealError::MalformedEnvelope);
        }
        let group = MlsGroup::load(
            self.provider.storage(),
            &GroupId::from_slice(&record.thread),
        )
        .map_err(crypto)?
        .ok_or(SealError::UnknownThread)?;
        if group.epoch().as_u64() != record.to_epoch {
            return Err(SealError::MalformedEnvelope);
        }

        let mut values = self
            .provider
            .storage()
            .values
            .write()
            .expect("storage lock");
        for entry in &record.entries {
            match &entry.old_value {
                Some(value) => {
                    values.insert(entry.key.clone(), value.clone());
                }
                None => {
                    values.remove(&entry.key);
                }
            }
        }
        drop(values);

        let mut group = MlsGroup::load(
            self.provider.storage(),
            &GroupId::from_slice(&record.thread),
        )
        .map_err(crypto)?
        .ok_or(SealError::UnknownThread)?;
        group
            .clear_pending_commit(self.provider.storage())
            .map_err(crypto)?;

        let mut values = self
            .provider
            .storage()
            .values
            .write()
            .expect("storage lock");
        if let Some(bytes) = values.get(&meta_key(&record.thread)) {
            if let Some(mut meta) = ThreadMeta::from_text(&record.thread, bytes) {
                meta.pending_state_id = None;
                values.insert(meta_key(&record.thread), meta.to_text());
            }
        }
        values.insert(reverted_key(&record.thread), Vec::new());
        Ok(())
    }

    /// drops this device's pending commit, if any.
    pub(super) fn clear_own(&self, thread: &[u8]) -> Result<(), SealError> {
        let (mut group, mut meta) = self.active(thread)?;
        group
            .clear_pending_commit(self.provider.storage())
            .map_err(crypto)?;
        meta.pending_state_id = None;
        self.put_meta(&meta);
        Ok(())
    }

    /// forgets the mls group of a thread (R5: the thread is archived and joined again from a
    /// fresh welcome); the thread's meta stays until that welcome replaces it.
    pub(super) fn forget(&self, thread: &[u8]) -> Result<(), SealError> {
        if let Some(mut group) =
            MlsGroup::load(self.provider.storage(), &GroupId::from_slice(thread)).map_err(crypto)?
        {
            group.delete(self.provider.storage()).map_err(crypto)?;
        }
        Ok(())
    }

    /// removes a device and merges at once (the poc's single committer).
    pub fn remove_device(&self, thread: &[u8], device: &DeviceRef) -> Result<Envelope, SealError> {
        // no ticket is checked, so the lifetime policy's time does not matter
        let staged = self.stage_commit(thread, &[], std::slice::from_ref(device), &[], 0)?;
        self.merge_pending(thread)?;
        Ok(staged.commit)
    }

    /// replaces this device's leaf keys: forward secrecy for what came before, post-compromise
    /// security for what comes after.
    pub fn rotate(&self, thread: &[u8], now: u64) -> Result<Envelope, SealError> {
        let (mut group, mut meta) = self.active(thread)?;
        let bundle = group
            .self_update(&self.provider, &self.signer, LeafNodeParameters::default())
            .map_err(crypto)?;
        let commit_id = blake3::hash(&bundle.commit().tls_serialize_detached().map_err(crypto)?)
            .to_hex()
            .to_string();
        meta.pending_state_id = Some(commit_id);
        self.put_meta(&meta);
        group.merge_pending_commit(&self.provider).map_err(crypto)?;
        if let Some(state_id) = meta.pending_state_id.take() {
            meta.lineage.push(state_id);
            self.keep_lineage(&mut meta);
        }
        self.clear_reverted(thread);
        meta.rotated_at = now;
        self.put_meta(&meta);
        let mut envelope = self.envelope(&meta, EnvelopeKind::Commit, bundle.commit())?;
        if let Some(state_id) = meta
            .lineage
            .iter()
            .rev()
            .nth(1)
            .and_then(|state| unhex(state))
        {
            envelope.state_ids = vec![state_id
                .try_into()
                .map_err(|_| SealError::MalformedEnvelope)?];
        } else {
            envelope.state_ids.clear();
        }
        Ok(envelope)
    }

    /// moves a thread to a new suite: a new thread with the same members (from their tickets for
    /// the new suite), a notice on the old thread, and the old thread marked superseded.
    pub fn rekey(
        &self,
        old: &[u8],
        suite: &str,
        new: &[u8],
        tickets: &[Ticket],
        allowed: &[DeviceRef],
        now: u64,
    ) -> Result<Rekeyed, SealError> {
        self.active(old)?;
        self.create_thread(suite, new, now)?;
        let welcome = self.add_devices(new, tickets, allowed, now)?.welcome;
        let notice = self.seal(old, REKEY_CONTENT_TYPE, new)?;
        self.supersede(old, new);
        Ok(Rekeyed { notice, welcome })
    }

    pub fn seal(
        &self,
        thread: &[u8],
        content_type: &str,
        bytes: &[u8],
    ) -> Result<Envelope, SealError> {
        if content_type.len() > MAX_CONTENT_TYPE_BYTES {
            return Err(SealError::MalformedEnvelope);
        }
        let (mut group, meta) = self.active(thread)?;
        if self.is_reverted(thread) {
            return Err(SealError::Behind);
        }
        let mut payload = vec![content_type.len() as u8];
        payload.extend_from_slice(content_type.as_bytes());
        payload.extend_from_slice(bytes);
        let message = group
            .create_message(&self.provider, &self.signer, &payload)
            .map_err(crypto)?;
        self.envelope(&meta, EnvelopeKind::Application, &message)
    }

    /// opens an envelope. `allowed` is the device set the caller derived from the device log: a
    /// credential outside it is refused even if the mls group still holds it.
    pub fn open(
        &self,
        envelope: &Envelope,
        allowed: &[DeviceRef],
        now: u64,
    ) -> Result<Opened, SealError> {
        self.open_with_record(envelope, allowed, now)
            .map(|(opened, _)| opened)
    }

    pub(super) fn open_with_record(
        &self,
        envelope: &Envelope,
        allowed: &[DeviceRef],
        now: u64,
    ) -> Result<(Opened, Option<MergeRecord>), SealError> {
        self.open_with_record_and_lineage(envelope, allowed, now, None)
    }

    pub(super) fn open_with_record_and_lineage(
        &self,
        envelope: &Envelope,
        allowed: &[DeviceRef],
        now: u64,
        current_lineage: Option<&[String]>,
    ) -> Result<(Opened, Option<MergeRecord>), SealError> {
        let info = suite::lookup(&envelope.suite)?;
        let message = MlsMessageIn::tls_deserialize_exact(&envelope.body)
            .map_err(|_| SealError::MalformedEnvelope)?;
        if envelope.kind == EnvelopeKind::Welcome {
            return self
                .join(envelope, info, message, allowed, now, current_lineage)
                .map(|opened| (opened, None));
        }
        let (mut group, mut meta) = self.active(&envelope.thread)?;
        if meta.suite != envelope.suite {
            return Err(SealError::SuiteMismatch {
                thread: meta.suite,
                envelope: envelope.suite.clone(),
            });
        }
        let protocol = message
            .try_into_protocol_message()
            .map_err(|_| SealError::MalformedEnvelope)?;
        if protocol.group_id().as_slice() != envelope.thread.as_slice() {
            return Err(SealError::UnknownThread);
        }
        // a message from a later epoch than this device holds: it missed a commit and must be
        // given the missing commits (or be added again) before it can read
        if protocol.epoch().as_u64() > group.epoch().as_u64() {
            return Err(SealError::Behind);
        }
        let merge_state = (protocol.content_type() == ContentType::Commit)
            .then(|| (group.epoch().as_u64(), self.storage_snapshot()));
        let processed = group
            .process_message_with_lifetime_policy(&self.provider, protocol, self.policy(now))
            .map_err(open_error)?;
        let sender = match processed.sender() {
            Sender::Member(index) => {
                let member = group.member_at(*index).ok_or(SealError::Tampered)?;
                credential::check(&member.credential, &member.signature_key, allowed)?
            }
            _ => return Err(SealError::Tampered),
        };
        match processed.into_content() {
            ProcessedMessageContent::ApplicationMessage(application) => {
                let (content_type, bytes) = split_payload(&application.into_bytes())?;
                if content_type == REKEY_CONTENT_TYPE {
                    self.supersede(&envelope.thread, &bytes);
                }
                Ok((
                    Opened::Message {
                        thread: envelope.thread.clone(),
                        content_type,
                        bytes,
                        sender,
                    },
                    None,
                ))
            }
            ProcessedMessageContent::StagedCommitMessage(staged) => {
                for add in staged.add_proposals() {
                    let leaf = add.add_proposal().key_package().leaf_node();
                    credential::check(leaf.credential(), leaf.signature_key().as_slice(), allowed)?;
                }
                group
                    .merge_staged_commit(&self.provider, *staged)
                    .map_err(crypto)?;
                meta.pending_state_id = None;
                meta.lineage
                    .push(blake3::hash(&envelope.body).to_hex().to_string());
                self.keep_lineage(&mut meta);
                self.put_meta(&meta);
                self.clear_reverted(&envelope.thread);
                let epoch = group.epoch().as_u64();
                let record = merge_state.map(|(from_epoch, before)| {
                    self.merge_record(&envelope.thread, from_epoch, epoch, before)
                });
                if group.is_active() {
                    Ok((
                        Opened::Commit {
                            thread: envelope.thread.clone(),
                            epoch,
                        },
                        record,
                    ))
                } else {
                    Ok((
                        Opened::Removed {
                            thread: envelope.thread.clone(),
                        },
                        record,
                    ))
                }
            }
            _ => Err(SealError::Crypto(
                "proposals are not supported in this poc".into(),
            )),
        }
    }

    /// a snapshot of everything this device holds (private keys included).
    pub fn export_state(&self) -> Vec<u8> {
        let values = self.provider.storage().values.read().expect("storage lock");
        let mut entries: Vec<_> = values.iter().collect();
        entries.sort();
        let mut out = (entries.len() as u32).to_be_bytes().to_vec();
        for (key, value) in entries {
            for part in [key, value] {
                out.extend_from_slice(&(part.len() as u32).to_be_bytes());
                out.extend_from_slice(part);
            }
        }
        out
    }

    #[cfg(test)]
    pub(super) fn test_exporter_secret(&self, thread: &[u8]) -> Result<Vec<u8>, SealError> {
        let (group, _) = self.active(thread)?;
        let secret = group
            .export_secret(
                self.provider.crypto(),
                "haruspex/order-spike",
                b"same-epoch-check",
                32,
            )
            .map_err(crypto)?;
        Ok(secret.as_slice().to_vec())
    }

    pub fn import_state(&self, state: &[u8]) -> Result<(), SealError> {
        let mut rest = state;
        let mut take = |len: usize| -> Result<&[u8], SealError> {
            let (head, tail) = rest
                .split_at_checked(len)
                .ok_or(SealError::MalformedEnvelope)?;
            rest = tail;
            Ok(head)
        };
        let count = u32::from_be_bytes(take(4)?.try_into().expect("four bytes"));
        let mut values = self
            .provider
            .storage()
            .values
            .write()
            .expect("storage lock");
        values.clear();
        for _ in 0..count {
            let key_len = u32::from_be_bytes(take(4)?.try_into().expect("four bytes")) as usize;
            let key = take(key_len)?.to_vec();
            let value_len = u32::from_be_bytes(take(4)?.try_into().expect("four bytes")) as usize;
            values.insert(key, take(value_len)?.to_vec());
        }
        Ok(())
    }

    fn join(
        &self,
        envelope: &Envelope,
        info: &SuiteInfo,
        message: MlsMessageIn,
        allowed: &[DeviceRef],
        now: u64,
        current_lineage: Option<&[String]>,
    ) -> Result<Opened, SealError> {
        let MlsMessageBodyIn::Welcome(welcome) = message.extract() else {
            return Err(SealError::MalformedEnvelope);
        };
        // assumption (CHAT): a member that never committed still carries its ticket's lifetime
        // in the tree; a joiner does not refuse the thread for it (rotation, R2, replaces those
        // leaves). the tickets themselves are checked against `now` when they are added.
        let staged = StagedWelcome::build_from_welcome(
            &self.provider,
            &join_config(self.retention),
            welcome,
        )
        .map_err(|_| SealError::NoTicket)?
        .leaf_node_lifetime_policy(LeafNodeLifetimePolicy::Skip)
        .build()
        .map_err(|_| SealError::NoTicket)?;
        if staged.group_context().ciphersuite() != info.ciphersuite {
            return Err(SealError::SuiteMismatch {
                thread: format!("{:?}", staged.group_context().ciphersuite()),
                envelope: envelope.suite.clone(),
            });
        }
        let welcome_epoch = staged.group_context().epoch().as_u64();
        if let (Some(current_lineage), Some(current_epoch)) =
            (current_lineage, self.epoch(&envelope.thread))
        {
            if !welcome_wins(
                current_lineage,
                &envelope.state_ids,
                current_epoch,
                welcome_epoch,
            ) {
                return Err(SealError::AlreadyOpened);
            }
        }
        for member in staged.members() {
            credential::check(&member.credential, &member.signature_key, allowed)?;
        }
        let group = staged.into_group(&self.provider).map_err(crypto)?;
        let thread = group.group_id().as_slice().to_vec();
        self.clear_reverted(&thread);
        self.put_meta(&ThreadMeta {
            thread: thread.clone(),
            suite: info.id.to_string(),
            library: LIBRARY.to_string(),
            created_at: now,
            rotated_at: now,
            superseded_by: None,
            lineage: envelope.state_ids.iter().map(|state| hex(state)).collect(),
            pending_state_id: None,
        });
        Ok(Opened::Joined {
            thread,
            suite: info.id.to_string(),
        })
    }

    fn package(
        &self,
        ticket: &Ticket,
        suite: &str,
        allowed: &[DeviceRef],
        policy: LeafNodeLifetimePolicy,
    ) -> Result<KeyPackage, SealError> {
        if ticket.suite != suite {
            return Err(SealError::SuiteMismatch {
                thread: suite.to_string(),
                envelope: ticket.suite.clone(),
            });
        }
        let package = KeyPackageIn::tls_deserialize_exact(&ticket.bytes)
            .map_err(|_| SealError::MalformedEnvelope)?
            .validate_with_lifetime_policy(self.provider.crypto(), ProtocolVersion::Mls10, policy)
            .map_err(|_| SealError::Tampered)?;
        let leaf = package.leaf_node();
        credential::check(leaf.credential(), leaf.signature_key().as_slice(), allowed)?;
        Ok(package)
    }

    fn policy(&self, now: u64) -> LeafNodeLifetimePolicy {
        LeafNodeLifetimePolicy::VerifyAt(now / 1000)
    }

    /// the group, which must exist and still include this device.
    fn active(&self, thread: &[u8]) -> Result<(MlsGroup, ThreadMeta), SealError> {
        let meta = self.thread_meta(thread).ok_or(SealError::UnknownThread)?;
        let group = MlsGroup::load(self.provider.storage(), &GroupId::from_slice(thread))
            .map_err(crypto)?
            .ok_or(SealError::UnknownThread)?;
        if !group.is_active() {
            return Err(SealError::Removed);
        }
        Ok((group, meta))
    }

    fn envelope(
        &self,
        meta: &ThreadMeta,
        kind: EnvelopeKind,
        message: &MlsMessageOut,
    ) -> Result<Envelope, SealError> {
        let body = message.tls_serialize_detached().map_err(crypto)?;
        let mut envelope = Envelope::new(&meta.suite, &meta.thread, kind, body);
        if kind != EnvelopeKind::Welcome {
            if let Some(state_id) = meta.lineage.last().and_then(|state| unhex(state)) {
                envelope.state_ids = vec![state_id
                    .try_into()
                    .map_err(|_| SealError::MalformedEnvelope)?];
            }
        }
        Ok(envelope)
    }

    fn keep_lineage(&self, meta: &mut ThreadMeta) {
        let keep = self.retention.saturating_add(1);
        if meta.lineage.len() > keep {
            meta.lineage.drain(..meta.lineage.len() - keep);
        }
    }

    fn put_meta(&self, meta: &ThreadMeta) {
        self.provider
            .storage()
            .values
            .write()
            .expect("storage lock")
            .insert(meta_key(&meta.thread), meta.to_text());
    }

    fn supersede(&self, old: &[u8], new: &[u8]) {
        if let Some(mut meta) = self.thread_meta(old) {
            meta.superseded_by = Some(new.to_vec());
            self.put_meta(&meta);
        }
    }

    fn storage_snapshot(&self) -> StorageSnapshot {
        StorageSnapshot(
            self.provider
                .storage()
                .values
                .read()
                .expect("storage lock")
                .clone(),
        )
    }

    fn merge_record(
        &self,
        thread: &[u8],
        from_epoch: u64,
        to_epoch: u64,
        before: StorageSnapshot,
    ) -> MergeRecord {
        let after = self.storage_snapshot();
        let mut entries = Vec::new();
        for (key, old_value) in &before.0 {
            if after.0.get(key) != Some(old_value) {
                entries.push(StorageEntry {
                    key: key.clone(),
                    old_value: Some(old_value.clone()),
                });
            }
        }
        for key in after.0.keys() {
            if !before.0.contains_key(key) {
                entries.push(StorageEntry {
                    key: key.clone(),
                    old_value: None,
                });
            }
        }
        MergeRecord {
            device: self.me.clone(),
            thread: thread.to_vec(),
            from_epoch,
            to_epoch,
            entries,
        }
    }

    fn is_reverted(&self, thread: &[u8]) -> bool {
        self.provider
            .storage()
            .values
            .read()
            .expect("storage lock")
            .contains_key(&reverted_key(thread))
    }

    fn clear_reverted(&self, thread: &[u8]) {
        self.provider
            .storage()
            .values
            .write()
            .expect("storage lock")
            .remove(&reverted_key(thread));
    }
}

/// the lifetime of the leaf a thread's creator starts with (its first commit replaces it).
const CREATOR_LEAF_LIFETIME_MS: u64 = 30 * 24 * 3600 * 1000;
/// the lifetime of a poc `ticket` (the manager's come from its `TicketPolicy`).
const TICKET_LIFETIME_MS: u64 = 30 * 24 * 3600 * 1000;

fn lifetime_from(now: u64, lifetime_ms: u64) -> Lifetime {
    let start = now / 1000;
    Lifetime::init(
        start.saturating_sub(LIFETIME_MARGIN_S),
        start.saturating_add(lifetime_ms / 1000),
    )
}

fn meta_key(thread: &[u8]) -> Vec<u8> {
    [META_PREFIX, thread].concat()
}

fn reverted_key(thread: &[u8]) -> Vec<u8> {
    [REVERTED_PREFIX, thread].concat()
}

/// the retention window and the padding are settings of each member, not of the group, so a
/// joiner must be given the same ones the creator uses.
fn join_config(retention: usize) -> MlsGroupJoinConfig {
    // a joined device commits too (it adds its own identity's devices, R1): its welcomes carry
    // the tree like the creator's
    MlsGroupJoinConfig::builder()
        .use_ratchet_tree_extension(true)
        .wire_format_policy(PURE_CIPHERTEXT_WIRE_FORMAT_POLICY)
        .max_past_epochs(retention)
        .padding_size(PADDING)
        .build()
}

fn split_payload(payload: &[u8]) -> Result<(String, Vec<u8>), SealError> {
    let (len, rest) = payload.split_first().ok_or(SealError::MalformedEnvelope)?;
    let (content_type, bytes) = rest
        .split_at_checked(*len as usize)
        .ok_or(SealError::MalformedEnvelope)?;
    let content_type =
        String::from_utf8(content_type.to_vec()).map_err(|_| SealError::MalformedEnvelope)?;
    Ok((content_type, bytes.to_vec()))
}

fn open_error<E>(error: ProcessMessageError<E>) -> SealError {
    match error {
        ProcessMessageError::ValidationError(ValidationError::WrongEpoch) => SealError::PastEpoch,
        ProcessMessageError::ValidationError(ValidationError::UnableToDecrypt(
            MessageDecryptionError::SecretTreeError(SecretTreeError::TooDistantInThePast),
        )) => SealError::PastEpoch,
        // the key for this message was deleted after it was read (or after its epoch passed):
        // a duplicate delivery, which a relay can cause, is refused the same way
        ProcessMessageError::ValidationError(ValidationError::UnableToDecrypt(
            MessageDecryptionError::SecretTreeError(SecretTreeError::SecretReuseError),
        )) => SealError::AlreadyOpened,
        ProcessMessageError::GroupStateError(MlsGroupStateError::UseAfterEviction) => {
            SealError::Removed
        }
        _ => SealError::Tampered,
    }
}

#[cfg(test)]
mod welcome_tests {
    use super::{hex, welcome_wins};

    #[test]
    fn welcome_lineage_and_epoch_choose_the_replacement() {
        let root = [1; 32];
        let current = [3; 32];
        let smaller = [2; 32];
        let larger = [4; 32];
        let current_lineage = [hex(&root), hex(&current)];

        assert!(welcome_wins(
            &current_lineage,
            &[root, current, larger],
            2,
            3,
        ));
        assert!(welcome_wins(&current_lineage, &[root, smaller], 2, 2,));
        assert!(!welcome_wins(&current_lineage, &[root, larger], 2, 2,));
        assert!(welcome_wins(&current_lineage, &[[5; 32]], 2, 3));
        assert!(!welcome_wins(&current_lineage, &[[5; 32]], 2, 2));
    }
}
