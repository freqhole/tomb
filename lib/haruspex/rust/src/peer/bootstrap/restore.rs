//! first-run restore from a `.haruspex-backup` file: preview, then recover the identity on this
//! device and import its chat history into empty conversations.

use std::sync::Arc;

use crate::{
    backup::parse_recovery_string,
    identity::Ed25519Signer,
    peer::{
        open_backup, preview_backup, recover_from_backup, BackupCopyFound, BackupImported,
        BackupPreview, BackupReason, PeerBackupError, PeerCore, PeerOptions, ProfilePatch,
        RandomIds, RestoreRefused,
    },
    social::{MemorySocialStore, SenderProfile},
};

use super::{
    Bootstrap, BootstrapError, BootstrapMaterial, BootstrapOrigin, BootstrapState,
    CreateIdentityInput,
};

impl From<RestoreRefused> for BootstrapError {
    fn from(refused: RestoreRefused) -> Self {
        Self::RestoreRefused {
            refusal: refused.refusal,
            detail: refused.detail,
        }
    }
}

/// what a restore may fill besides the name and bio.
#[derive(Debug, Clone, Copy, Default, serde::Deserialize)]
#[serde(deny_unknown_fields)]
#[non_exhaustive]
pub struct RestoreChoices {
    /// fill the saved picture and accent; never on by default.
    #[serde(default)]
    pub cosmetics: bool,
}

impl RestoreChoices {
    pub fn with_cosmetics(cosmetics: bool) -> Self {
        Self { cosmetics }
    }
}

impl Bootstrap {
    fn fail<T>(&self, error: BootstrapError) -> Result<T, BootstrapError> {
        self.publish(BootstrapState::Failed {
            error: error.clone(),
        });
        Err(error)
    }

    /// finds a sealed copy using a fresh, memory-only identity and the hubs in the code.
    pub async fn find_backup_copy(&self, code: &str) -> Result<BackupCopyFound, PeerBackupError> {
        let _active = self.begin().map_err(|_| BackupReason::Failed)?;
        self.require_empty().map_err(|_| BackupReason::Failed)?;
        let (_, hubs) = parse_recovery_string(code).map_err(BackupReason::from)?;
        if hubs.is_empty() {
            return Err(BackupReason::NoHub.into());
        }
        let ports = &self.0.ports;
        let link = ports.link.as_ref().ok_or(BackupReason::NoHub)?;
        let mut seed = ports
            .runtime
            .generate()
            .await
            .map_err(|_| BackupReason::Failed)?;
        let transport = link.prepare(&seed).await;
        let signer = Arc::new(Ed25519Signer::from_seed(&seed));
        seed.fill(0);
        let transport = transport.map_err(|_| BackupReason::HubUnreachable)?;
        let store = Arc::new(
            MemorySocialStore::new(signer.key().clone()).map_err(|_| BackupReason::Failed)?,
        );
        let peer = PeerCore::open(PeerOptions::new(
            SenderProfile {
                name: "backup lookup".into(),
                bio: None,
                avatar: None,
                accent: None,
            },
            store,
            transport,
            signer,
            ports.clock.clone(),
            Arc::new(RandomIds),
        ))
        .map_err(|_| BackupReason::Failed)?;
        let result = peer.backup().find_copy(code).await;
        let _ = peer.shutdown().await;
        result
    }

    /// opens a backup file with its recovery code and says what it holds; signs and writes
    /// nothing.
    pub async fn preview_restore(
        &self,
        bytes: &[u8],
        recovery_code: &str,
    ) -> Result<BackupPreview, BootstrapError> {
        let _active = self.begin()?;
        self.require_empty()?;
        let opened = open_backup(bytes, recovery_code).map_err(RestoreRefused::from)?;
        Ok(preview_backup(&opened)?)
    }

    /// recovers the identity on this device from a backup file, then imports its chat history
    /// into empty conversations. a refusal writes nothing and returns to `Empty`, so another code
    /// or file can be tried. the code should be used on one device only: if two devices use it,
    /// only one of them keeps working.
    pub async fn restore_file(
        &self,
        bytes: &[u8],
        recovery_code: &str,
        choices: RestoreChoices,
    ) -> Result<BackupImported, BootstrapError> {
        let _active = self.begin()?;
        self.require_empty()?;
        self.publish(BootstrapState::Creating);
        let ports = &self.0.ports;
        let saved = async {
            let opened = open_backup(bytes, recovery_code).map_err(RestoreRefused::from)?;
            let _exclusive = ports.exclusive.lock().await;
            if ports.store.find().await?.is_some() {
                return Err(BootstrapError::IdentityExists);
            }
            let key = ports.runtime.generate().await?;
            let recovered =
                recover_from_backup(&opened, &Ed25519Signer::from_seed(&key), ports.clock.now())?;
            let profile = &opened.payload.profile;
            let material = BootstrapMaterial {
                key,
                identity: recovered.identity,
                ops: recovered.ops,
                origin: BootstrapOrigin::Recovered {
                    profile: CreateIdentityInput {
                        bio: profile.bio.clone(),
                        ..CreateIdentityInput::new(profile.name.clone())
                    },
                },
            };
            ports.store.create_if_absent(&material).await?;
            let cosmetics = ProfilePatch {
                avatar: profile
                    .avatar
                    .as_ref()
                    .map(|avatar| Some(avatar.data.clone())),
                accent: profile.accent.map(|accent| Some(accent as f64)),
                ..Default::default()
            };
            Ok((material, cosmetics))
        }
        .await;
        let (material, cosmetics) = match saved {
            Ok(saved) => saved,
            Err(error @ BootstrapError::RestoreRefused { .. }) => {
                // nothing was written, so the person can try another code or file.
                self.publish(BootstrapState::Empty);
                return Err(error);
            }
            Err(error) => return self.fail(error),
        };
        let peer = match self.start(&material, None).await {
            Ok(BootstrapState::Ready { peer }) => peer,
            Ok(_) => return self.fail(BootstrapError::failed("the restored peer did not start")),
            Err(error) => return self.fail(error),
        };
        if choices.cosmetics && (cosmetics.avatar.is_some() || cosmetics.accent.is_some()) {
            if let Err(error) = peer.profile_update(cosmetics).await {
                let _ = peer.shutdown().await;
                return self.fail(BootstrapError::failed(format!(
                    "could not write the restored profile: {error}"
                )));
            }
        }
        let history = peer.backup().import_file(bytes, recovery_code).await;
        self.publish(BootstrapState::Ready { peer });
        history.map_err(|error: PeerBackupError| {
            BootstrapError::failed(format!(
                "the account was restored, but its history was not imported: {error}"
            ))
        })
    }
}
