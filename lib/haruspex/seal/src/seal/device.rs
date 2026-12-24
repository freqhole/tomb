//! a device and its sealed threads: create a thread, add and remove devices, rotate keys, re-key
//! to a new suite, seal and open. the only file that talks to openmls.
//!
//! `now` is always a parameter; randomness comes from the crypto provider (the one adapter that
//! owns it). the caller delivers what an operation returns: a commit to the other members and a
//! welcome to the devices that were added. this poc merges a commit as soon as it is made (a
//! single committer); integration confirms delivery first.

use openmls::framing::errors::{MessageDecryptionError, SecretTreeError};
use openmls::prelude::{
    tls_codec::{Deserialize as _, Serialize as _},
    *,
};
use openmls_basic_credential::SignatureKeyPair;
use openmls_rust_crypto::OpenMlsRustCrypto;

use super::credential;
use super::error::SealError;
use super::model::{DeviceRef, Envelope, EnvelopeKind, Opened, ThreadMeta, Ticket};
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
const MAX_CONTENT_TYPE_BYTES: usize = 64;

pub struct Device {
    provider: OpenMlsRustCrypto,
    signer: SignatureKeyPair,
    credential: CredentialWithKey,
    me: DeviceRef,
}

/// what adding devices produces: the commit goes to the existing members, the welcome to the new ones.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct Added {
    pub commit: Envelope,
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
        })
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
    pub fn ticket(&self, suite: &str) -> Result<Ticket, SealError> {
        let info = suite::creatable(suite)?;
        let bundle = KeyPackage::builder()
            .build(
                info.ciphersuite,
                &self.provider,
                &self.signer,
                self.credential.clone(),
            )
            .map_err(crypto)?;
        let bytes = bundle
            .key_package()
            .tls_serialize_detached()
            .map_err(crypto)?;
        Ok(Ticket::new(info.id, bytes))
    }

    pub fn create_thread(&self, suite: &str, thread: &[u8], now: u64) -> Result<(), SealError> {
        let info = suite::creatable(suite)?;
        if self.thread_meta(thread).is_some() {
            return Err(SealError::ThreadExists);
        }
        let config = MlsGroupCreateConfig::builder()
            .ciphersuite(info.ciphersuite)
            .use_ratchet_tree_extension(true)
            .wire_format_policy(PURE_CIPHERTEXT_WIRE_FORMAT_POLICY)
            .max_past_epochs(RETENTION_EPOCHS)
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
        });
        Ok(())
    }

    /// adds devices from their tickets. every ticket must be for the thread's suite and name a
    /// device in `allowed`.
    pub fn add_devices(
        &self,
        thread: &[u8],
        tickets: &[Ticket],
        allowed: &[DeviceRef],
    ) -> Result<Added, SealError> {
        let (mut group, meta) = self.active(thread)?;
        let packages = tickets
            .iter()
            .map(|ticket| self.package(ticket, &meta.suite, allowed))
            .collect::<Result<Vec<_>, _>>()?;
        if packages.is_empty() {
            return Err(SealError::NoTicket);
        }
        let (commit, welcome, _) = group
            .add_members(&self.provider, &self.signer, &packages)
            .map_err(crypto)?;
        group.merge_pending_commit(&self.provider).map_err(crypto)?;
        Ok(Added {
            commit: self.envelope(&meta, EnvelopeKind::Commit, &commit)?,
            welcome: self.envelope(&meta, EnvelopeKind::Welcome, &welcome)?,
        })
    }

    pub fn remove_device(&self, thread: &[u8], device: &DeviceRef) -> Result<Envelope, SealError> {
        let (mut group, meta) = self.active(thread)?;
        let index = group
            .members()
            .find(|member| {
                credential::device_of(&member.credential, &member.signature_key).as_ref()
                    == Ok(device)
            })
            .map(|member| member.index)
            .ok_or_else(|| SealError::NotAllowed {
                device: device.device.clone(),
            })?;
        let (commit, _, _) = group
            .remove_members(&self.provider, &self.signer, &[index])
            .map_err(crypto)?;
        group.merge_pending_commit(&self.provider).map_err(crypto)?;
        self.envelope(&meta, EnvelopeKind::Commit, &commit)
    }

    /// replaces this device's leaf keys: forward secrecy for what came before, post-compromise
    /// security for what comes after.
    pub fn rotate(&self, thread: &[u8], now: u64) -> Result<Envelope, SealError> {
        let (mut group, mut meta) = self.active(thread)?;
        let bundle = group
            .self_update(&self.provider, &self.signer, LeafNodeParameters::default())
            .map_err(crypto)?;
        group.merge_pending_commit(&self.provider).map_err(crypto)?;
        meta.rotated_at = now;
        self.put_meta(&meta);
        self.envelope(&meta, EnvelopeKind::Commit, bundle.commit())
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
        let welcome = self.add_devices(new, tickets, allowed)?.welcome;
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
        let info = suite::lookup(&envelope.suite)?;
        let message = MlsMessageIn::tls_deserialize_exact(&envelope.body)
            .map_err(|_| SealError::MalformedEnvelope)?;
        if envelope.kind == EnvelopeKind::Welcome {
            return self.join(envelope, info, message, allowed, now);
        }
        let (mut group, meta) = self.active(&envelope.thread)?;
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
        let processed = group
            .process_message(&self.provider, protocol)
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
                Ok(Opened::Message {
                    thread: envelope.thread.clone(),
                    content_type,
                    bytes,
                    sender,
                })
            }
            ProcessedMessageContent::StagedCommitMessage(staged) => {
                for add in staged.add_proposals() {
                    let leaf = add.add_proposal().key_package().leaf_node();
                    credential::check(leaf.credential(), leaf.signature_key().as_slice(), allowed)?;
                }
                group
                    .merge_staged_commit(&self.provider, *staged)
                    .map_err(crypto)?;
                if group.is_active() {
                    Ok(Opened::Commit {
                        thread: envelope.thread.clone(),
                        epoch: group.epoch().as_u64(),
                    })
                } else {
                    Ok(Opened::Removed {
                        thread: envelope.thread.clone(),
                    })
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
    ) -> Result<Opened, SealError> {
        let MlsMessageBodyIn::Welcome(welcome) = message.extract() else {
            return Err(SealError::MalformedEnvelope);
        };
        let staged = StagedWelcome::new_from_welcome(&self.provider, &join_config(), welcome, None)
            .map_err(|_| SealError::NoTicket)?;
        if staged.group_context().ciphersuite() != info.ciphersuite {
            return Err(SealError::SuiteMismatch {
                thread: format!("{:?}", staged.group_context().ciphersuite()),
                envelope: envelope.suite.clone(),
            });
        }
        for member in staged.members() {
            credential::check(&member.credential, &member.signature_key, allowed)?;
        }
        let group = staged.into_group(&self.provider).map_err(crypto)?;
        let thread = group.group_id().as_slice().to_vec();
        self.put_meta(&ThreadMeta {
            thread: thread.clone(),
            suite: info.id.to_string(),
            library: LIBRARY.to_string(),
            created_at: now,
            rotated_at: now,
            superseded_by: None,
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
    ) -> Result<KeyPackage, SealError> {
        if ticket.suite != suite {
            return Err(SealError::SuiteMismatch {
                thread: suite.to_string(),
                envelope: ticket.suite.clone(),
            });
        }
        let package = KeyPackageIn::tls_deserialize_exact(&ticket.bytes)
            .map_err(|_| SealError::MalformedEnvelope)?
            .validate(self.provider.crypto(), ProtocolVersion::Mls10)
            .map_err(|_| SealError::Tampered)?;
        let leaf = package.leaf_node();
        credential::check(leaf.credential(), leaf.signature_key().as_slice(), allowed)?;
        Ok(package)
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
        Ok(Envelope::new(&meta.suite, &meta.thread, kind, body))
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
}

fn meta_key(thread: &[u8]) -> Vec<u8> {
    [META_PREFIX, thread].concat()
}

/// the retention window and the padding are settings of each member, not of the group, so a
/// joiner must be given the same ones the creator uses.
fn join_config() -> MlsGroupJoinConfig {
    MlsGroupJoinConfig::builder()
        .wire_format_policy(PURE_CIPHERTEXT_WIRE_FORMAT_POLICY)
        .max_past_epochs(RETENTION_EPOCHS)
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
