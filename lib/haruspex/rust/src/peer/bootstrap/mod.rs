//! first-run state and ports. an empty open only reads the identity store.
//! peer core and transports do not depend on bootstrap; apps can omit this module.

mod file;
mod link;
#[cfg(feature = "iroh")]
mod options;
#[cfg(feature = "backup")]
mod restore;
#[cfg(feature = "iroh")]
mod runtime;
mod seed;
#[cfg(feature = "iroh")]
mod sqlite;
#[cfg(feature = "iroh")]
mod transport;

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use tokio::sync::{watch, OwnedMutexGuard};
use zod_gen_derive::ZodSchema;

use crate::{
    devices::{create_genesis, link::LinkBundle, DeviceOp},
    identity::{Ed25519Signer, PeerKey},
    social::{PresenceAudience, ProfileRules, Reachability, MAX_UNIX_MILLIS},
};

use super::{ChangeHook, Clock, PeerCore, RequestsAnswer, SettingsPatch, Transport};

pub use file::FileBootstrapStore;
#[cfg(feature = "iroh")]
pub use options::{BootstrapOptions, BootstrapPaths};
#[cfg(feature = "backup")]
pub use restore::RestoreChoices;
#[cfg(feature = "iroh")]
pub use runtime::open_bootstrap;
pub use seed::{Seed, SeedProfile, SeedStores};

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
#[non_exhaustive]
pub struct CreateIdentityInput {
    pub name: String,
    pub bio: Option<String>,
    pub avatar: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accent: Option<i64>,
    pub settings: Option<BootstrapSettings>,
}

impl CreateIdentityInput {
    pub fn new(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            bio: None,
            avatar: None,
            accent: None,
            settings: None,
        }
    }

    fn validate(mut self, rules: ProfileRules) -> Result<Self, BootstrapError> {
        self.name = rules.validate_display_name(&self.name).map_err(|error| {
            invalid(
                ProfileField::Name,
                super::ProfileUpdateError::from(error).code(),
            )
        })?;
        if self.name.is_empty() {
            return Err(invalid(ProfileField::Name, "display_name_required"));
        }
        self.bio = Some(
            rules
                .validate_bio(self.bio.as_deref().unwrap_or_default())
                .map_err(|error| {
                    invalid(
                        ProfileField::Bio,
                        super::ProfileUpdateError::from(error).code(),
                    )
                })?,
        );
        if let Some(avatar) = &self.avatar {
            rules.validate_avatar(avatar).map_err(|error| {
                invalid(
                    ProfileField::Avatar,
                    super::ProfileUpdateError::from(error).code(),
                )
            })?;
            if !avatar.starts_with("data:") {
                return Err(invalid(ProfileField::Avatar, "avatar_invalid"));
            }
        }
        if self
            .accent
            .is_some_and(|accent| !(-MAX_UNIX_MILLIS..=MAX_UNIX_MILLIS).contains(&accent))
        {
            return Err(invalid(ProfileField::Accent, "accent_invalid"));
        }
        Ok(self)
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[non_exhaustive]
pub struct BootstrapSettings {
    pub reachability: Option<Reachability>,
    pub presence_audience: Option<PresenceAudience>,
    pub requests: Option<RequestsAnswer>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ZodSchema)]
pub enum ProfileField {
    #[serde(rename = "name")]
    Name,
    #[serde(rename = "bio")]
    Bio,
    #[serde(rename = "avatar")]
    Avatar,
    #[serde(rename = "accent")]
    Accent,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ZodSchema, thiserror::Error)]
#[serde(tag = "reason")]
#[non_exhaustive]
pub enum BootstrapError {
    #[error("an identity already exists")]
    #[serde(rename = "identity_exists")]
    IdentityExists,
    #[error("bootstrap is busy")]
    #[serde(rename = "busy")]
    Busy,
    #[error("device linking is unavailable")]
    #[serde(rename = "link_unavailable")]
    LinkUnavailable,
    #[error("a cast seed requires memory storage")]
    #[serde(rename = "seed_requires_memory")]
    SeedRequiresMemory,
    #[error("a cast seed cannot replace bootstrap ports")]
    #[serde(rename = "seed_ports_override")]
    SeedPortsOverride,
    #[error("unknown cast name {name}; available: {available}")]
    #[serde(rename = "unknown_cast_name")]
    UnknownCastName { name: String, available: String },
    #[error("{detail}")]
    #[serde(rename = "failed")]
    Failed { detail: String },
    #[error("invalid {field:?}: {error}")]
    #[serde(rename = "invalid_profile")]
    InvalidProfile { field: ProfileField, error: String },
    /// a backup file restore that wrote nothing; each refusal is a distinct screen.
    #[cfg(feature = "backup")]
    #[error("{detail}")]
    #[serde(rename = "restore_refused")]
    RestoreRefused {
        refusal: super::RestoreRefusal,
        detail: String,
    },
}

impl BootstrapError {
    pub fn failed(error: impl ToString) -> Self {
        Self::Failed {
            detail: error.to_string(),
        }
    }

    pub fn code(&self) -> &'static str {
        match self {
            Self::IdentityExists => "identity_exists",
            Self::Busy => "busy",
            Self::LinkUnavailable => "link_unavailable",
            Self::SeedRequiresMemory => "seed_requires_memory",
            Self::SeedPortsOverride => "seed_ports_override",
            Self::UnknownCastName { .. } => "unknown_cast_name",
            Self::Failed { .. } => "failed",
            Self::InvalidProfile { .. } => "invalid_profile",
            #[cfg(feature = "backup")]
            Self::RestoreRefused { .. } => "restore_refused",
        }
    }
}

fn invalid(field: ProfileField, error: impl ToString) -> BootstrapError {
    BootstrapError::InvalidProfile {
        field,
        error: error.to_string(),
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[non_exhaustive]
pub struct BootstrapMaterial {
    pub key: [u8; 32],
    pub identity: PeerKey,
    pub ops: Vec<DeviceOp>,
    #[serde(flatten)]
    pub origin: BootstrapOrigin,
}

impl BootstrapMaterial {
    pub fn created(key: [u8; 32], profile: CreateIdentityInput) -> Result<Self, BootstrapError> {
        let signer = Ed25519Signer::from_seed(&key);
        Ok(Self {
            key,
            identity: signer.key().clone(),
            ops: vec![create_genesis(&signer).map_err(BootstrapError::failed)?],
            origin: BootstrapOrigin::Created { profile },
        })
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[non_exhaustive]
pub enum BootstrapOrigin {
    Created {
        profile: CreateIdentityInput,
    },
    /// recovered from a backup file: the ops hold the recovery that vouches for `key`.
    Recovered {
        profile: CreateIdentityInput,
    },
    Linked {
        bundle: LinkBundle,
    },
}

#[async_trait]
pub trait BootstrapStore: Send + Sync {
    async fn find(&self) -> Result<Option<BootstrapMaterial>, BootstrapError>;
    /// atomically publishes the material without replacing any existing record.
    async fn create_if_absent(&self, material: &BootstrapMaterial) -> Result<(), BootstrapError>;
}

#[derive(Default)]
pub struct MemoryBootstrapStore(Mutex<Option<BootstrapMaterial>>);

#[async_trait]
impl BootstrapStore for MemoryBootstrapStore {
    async fn find(&self) -> Result<Option<BootstrapMaterial>, BootstrapError> {
        Ok(self.0.lock().unwrap().clone())
    }

    async fn create_if_absent(&self, material: &BootstrapMaterial) -> Result<(), BootstrapError> {
        let mut stored = self.0.lock().unwrap();
        if stored.is_some() {
            return Err(BootstrapError::IdentityExists);
        }
        *stored = Some(material.clone());
        Ok(())
    }
}

#[async_trait]
pub trait BootstrapRuntime: Send + Sync {
    async fn generate(&self) -> Result<[u8; 32], BootstrapError>;
    async fn start(
        &self,
        material: &BootstrapMaterial,
        linked_transport: Option<Arc<dyn Transport>>,
    ) -> Result<PeerCore, BootstrapError>;
}

#[async_trait]
pub trait BootstrapLink: Send + Sync {
    /// dropping the last transport handle must release the temporary listener.
    async fn prepare(&self, key: &[u8; 32]) -> Result<Arc<dyn Transport>, BootstrapError>;
}

#[non_exhaustive]
pub struct BootstrapPorts {
    pub store: Arc<dyn BootstrapStore>,
    pub runtime: Arc<dyn BootstrapRuntime>,
    pub clock: Arc<dyn Clock>,
    pub exclusive: Arc<tokio::sync::Mutex<()>>,
    pub rules: ProfileRules,
    pub link: Option<Arc<dyn BootstrapLink>>,
    pub on_change: Option<ChangeHook>,
}

impl BootstrapPorts {
    pub fn new(
        store: Arc<dyn BootstrapStore>,
        runtime: Arc<dyn BootstrapRuntime>,
        clock: Arc<dyn Clock>,
    ) -> Self {
        Self {
            store,
            runtime,
            clock,
            exclusive: Default::default(),
            rules: ProfileRules::default(),
            link: None,
            on_change: None,
        }
    }
}

#[derive(Clone)]
#[non_exhaustive]
pub enum BootstrapState {
    Checking,
    Empty,
    Creating,
    Linking { offer: Option<BootstrapOffer> },
    Ready { peer: Arc<PeerCore> },
    Failed { error: BootstrapError },
}

pub use link::BootstrapOffer;

#[derive(Clone)]
pub struct Bootstrap(Arc<Inner>);

struct Inner {
    ports: BootstrapPorts,
    active: Arc<tokio::sync::Mutex<()>>,
    state: watch::Sender<BootstrapState>,
    attempt: Mutex<Option<Arc<link::Attempt>>>,
}

impl Bootstrap {
    pub fn new(ports: BootstrapPorts) -> Self {
        Self(Arc::new(Inner {
            ports,
            active: Default::default(),
            state: watch::Sender::new(BootstrapState::Checking),
            attempt: Mutex::new(None),
        }))
    }

    pub fn state(&self) -> BootstrapState {
        self.0.state.borrow().clone()
    }

    pub fn subscribe(&self) -> watch::Receiver<BootstrapState> {
        self.0.state.subscribe()
    }

    pub fn can_connect(&self) -> bool {
        self.0.ports.link.is_some()
    }

    /// whether this build can restore from a backup file.
    pub fn can_restore(&self) -> bool {
        cfg!(feature = "backup")
    }

    /// cancels linking and closes the active peer, if any.
    pub async fn shutdown(&self) -> Result<(), BootstrapError> {
        self.cancel().await?;
        let _active = self.begin()?;
        if let BootstrapState::Ready { peer } = self.state() {
            peer.shutdown().await.map_err(BootstrapError::failed)?;
        }
        Ok(())
    }

    fn publish(&self, state: BootstrapState) {
        self.0.state.send_replace(state);
        if let Some(changed) = &self.0.ports.on_change {
            changed();
        }
    }

    fn begin(&self) -> Result<OwnedMutexGuard<()>, BootstrapError> {
        self.0
            .active
            .clone()
            .try_lock_owned()
            .map_err(|_| BootstrapError::Busy)
    }

    fn require_empty(&self) -> Result<(), BootstrapError> {
        match self.state() {
            BootstrapState::Checking
            | BootstrapState::Creating
            | BootstrapState::Linking { .. } => Err(BootstrapError::Busy),
            BootstrapState::Ready { .. } => Err(BootstrapError::IdentityExists),
            _ => Ok(()),
        }
    }

    fn finish(&self, result: Result<BootstrapState, BootstrapError>) -> Result<(), BootstrapError> {
        match result {
            Ok(state) => {
                self.publish(state);
                Ok(())
            }
            Err(error) => {
                self.publish(BootstrapState::Failed {
                    error: error.clone(),
                });
                Err(error)
            }
        }
    }

    pub async fn open(&self) -> Result<(), BootstrapError> {
        let _active = self.begin()?;
        if matches!(self.state(), BootstrapState::Ready { .. }) {
            return Ok(());
        }
        self.publish(BootstrapState::Checking);
        self.finish(
            async {
                match self.0.ports.store.find().await? {
                    Some(material) => self.start(&material, None).await,
                    None => Ok(BootstrapState::Empty),
                }
            }
            .await,
        )
    }

    pub async fn create_identity(&self, input: CreateIdentityInput) -> Result<(), BootstrapError> {
        let _active = self.begin()?;
        self.require_empty()?;
        let profile = input.validate(self.0.ports.rules)?;
        self.publish(BootstrapState::Creating);
        self.finish(
            async {
                let ports = &self.0.ports;
                let material = {
                    let _exclusive = ports.exclusive.lock().await;
                    if ports.store.find().await?.is_some() {
                        return Err(BootstrapError::IdentityExists);
                    }
                    let material =
                        BootstrapMaterial::created(ports.runtime.generate().await?, profile)?;
                    ports.store.create_if_absent(&material).await?;
                    material
                };
                self.start(&material, None).await
            }
            .await,
        )
    }

    /// starts the peer and seeds the first-run answers that are neither stored nor locked, so an
    /// identity created before the answers were stored reopens with them; a refusal fails the start.
    async fn start(
        &self,
        material: &BootstrapMaterial,
        transport: Option<Arc<dyn Transport>>,
    ) -> Result<BootstrapState, BootstrapError> {
        let peer = self.0.ports.runtime.start(material, transport).await?;
        if let BootstrapOrigin::Created {
            profile:
                CreateIdentityInput {
                    settings: Some(answers),
                    ..
                },
        } = &material.origin
        {
            let patch = SettingsPatch {
                presence: answers.presence_audience,
                requests: answers.requests,
                reachability: answers.reachability,
                ..Default::default()
            };
            if let Err(error) = peer.settings_seed(patch).await {
                let _ = peer.shutdown().await;
                return Err(BootstrapError::failed(format!(
                    "could not write the first-run settings: {error}"
                )));
            }
        }
        Ok(BootstrapState::Ready {
            peer: Arc::new(peer),
        })
    }
}
