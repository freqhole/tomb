use std::path::PathBuf;

use ::iroh::{endpoint::presets, Endpoint, SecretKey};

use crate::{
    devices::{DeviceLimits, DeviceOpStore, MemoryDeviceOpStore},
    peer::{
        avatar::{AvatarStore, MemoryAvatarStore},
        IdSource, IrohTransport, PeerDeviceOptions, PeerOptions, RandomIds, SystemClock,
    },
    social::{ContactProfile, MemorySocialStore, SenderProfile, SocialStore},
};

use super::*;

#[derive(Clone, Default)]
#[non_exhaustive]
pub struct BootstrapPaths {
    pub social: Option<PathBuf>,
    pub devices: Option<PathBuf>,
    pub avatars: Option<PathBuf>,
    pub key: Option<PathBuf>,
}

#[non_exhaustive]
pub struct BootstrapOptions {
    pub data_dir: PathBuf,
    pub paths: BootstrapPaths,
    /// ignores all paths and uses in-memory adapters.
    pub memory: bool,
    pub on_change: Option<ChangeHook>,
    pub clock: Option<Arc<dyn Clock>>,
    pub ids: Option<Arc<dyn IdSource>>,
    pub configure: Option<Box<dyn FnOnce(&mut BootstrapPorts) + Send + Sync>>,
}

impl BootstrapOptions {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            data_dir: data_dir.into(),
            paths: BootstrapPaths::default(),
            memory: false,
            on_change: None,
            clock: None,
            ids: None,
            configure: None,
        }
    }
}

/// opens a returning identity or reports an empty installation without creating files or starting
/// iroh. use `configure` to replace ports before the initial read.
pub async fn open_bootstrap(mut options: BootstrapOptions) -> Result<Bootstrap, BootstrapError> {
    let store: Arc<dyn BootstrapStore> = if options.memory {
        Arc::new(MemoryBootstrapStore::default())
    } else {
        Arc::new(FileBootstrapStore::new(
            options
                .paths
                .key
                .take()
                .unwrap_or_else(|| options.data_dir.join("iroh-secret-key")),
        ))
    };
    let clock = options
        .clock
        .take()
        .unwrap_or_else(|| Arc::new(SystemClock::new()));
    let on_change = options.on_change.clone();
    let configure = options.configure.take();
    let mut ports = BootstrapPorts::new(
        store,
        Arc::new(Runtime {
            options,
            clock: clock.clone(),
        }),
        clock,
    );
    ports.link = Some(Arc::new(IrohLink));
    ports.on_change = on_change;
    if let Some(configure) = configure {
        configure(&mut ports);
    }
    let bootstrap = Bootstrap::new(ports);
    bootstrap.open().await?;
    Ok(bootstrap)
}

struct Runtime {
    options: BootstrapOptions,
    clock: Arc<dyn Clock>,
}

struct IrohLink;

#[async_trait]
impl BootstrapLink for IrohLink {
    async fn prepare(&self, key: &[u8; 32]) -> Result<Arc<dyn Transport>, BootstrapError> {
        let endpoint = Endpoint::builder(presets::Minimal).secret_key(SecretKey::from_bytes(key));
        #[cfg(feature = "augur")]
        let endpoint = endpoint.address_lookup(crate::augur::builder());
        let endpoint = endpoint.bind().await.map_err(BootstrapError::failed)?;
        let signer = Ed25519Signer::from_seed(key);
        Ok(Arc::new(
            IrohTransport::new(endpoint, signer.key().clone(), None)
                .map_err(BootstrapError::failed)?,
        ))
    }
}

pub(super) struct Stores {
    pub social: Arc<dyn SocialStore>,
    pub devices: Arc<dyn DeviceOpStore>,
    pub avatars: Arc<dyn AvatarStore>,
}

#[async_trait]
impl BootstrapRuntime for Runtime {
    async fn generate(&self) -> Result<[u8; 32], BootstrapError> {
        Ok(SecretKey::generate().to_bytes())
    }

    async fn start(
        &self,
        material: &BootstrapMaterial,
        linked_transport: Option<Arc<dyn Transport>>,
    ) -> Result<PeerCore, BootstrapError> {
        let stores = if self.options.memory {
            Stores {
                social: Arc::new(
                    MemorySocialStore::new(material.identity.clone())
                        .map_err(BootstrapError::failed)?,
                ),
                devices: Arc::new(MemoryDeviceOpStore::default()),
                avatars: Arc::new(MemoryAvatarStore::default()),
            }
        } else {
            super::sqlite::stores(&self.options, &material.identity).await?
        };
        let transport = match linked_transport {
            Some(transport) => transport,
            None => IrohLink.prepare(&material.key).await?,
        };
        let admission = stores
            .devices
            .add(&material.identity, &material.ops, &DeviceLimits::default())
            .await
            .map_err(BootstrapError::failed)?;
        if !admission.refused.is_empty() || !admission.invalid.is_empty() {
            return Err(BootstrapError::failed(
                "stored device operations were refused",
            ));
        }
        let (mut identity, settings) = profile(material)?;
        let avatar = match &material.origin {
            BootstrapOrigin::Created { .. } => identity.avatar.take().map(|data| {
                let hash = crate::peer::avatar::hash(&data);
                identity.avatar = Some(hash.clone());
                (hash, data)
            }),
            _ => None,
        };
        let mut options = PeerOptions::new(
            identity,
            stores.social,
            transport,
            Arc::new(Ed25519Signer::from_seed(&material.key)),
            self.clock.clone(),
            self.options
                .ids
                .clone()
                .unwrap_or_else(|| Arc::new(RandomIds)),
        );
        options.devices = Some(PeerDeviceOptions::new(
            material.identity.clone(),
            stores.devices,
        ));
        options.avatar_store = stores.avatars.clone();
        options.reachability = settings.reachability.unwrap_or(Reachability::Friends);
        options.initial_audience = settings
            .presence_audience
            .unwrap_or(PresenceAudience::Friends);
        options.on_change = self.options.on_change.clone();
        let peer = PeerCore::open(options).map_err(BootstrapError::failed)?;
        if let Some((hash, data)) = avatar {
            let card = peer
                .profile_get()
                .await
                .map_err(BootstrapError::failed)?
                .card;
            if card.avatar.as_ref() == Some(&hash)
                && stores
                    .avatars
                    .get(&hash)
                    .await
                    .map_err(BootstrapError::failed)?
                    .is_none()
            {
                stores
                    .avatars
                    .put(&hash, &data)
                    .await
                    .map_err(BootstrapError::failed)?;
            }
        }
        peer.snapshot().await.map_err(BootstrapError::failed)?;
        Ok(peer)
    }
}

fn profile(
    material: &BootstrapMaterial,
) -> Result<(SenderProfile, BootstrapSettings), BootstrapError> {
    match &material.origin {
        BootstrapOrigin::Created { profile } => Ok((
            SenderProfile {
                name: profile.name.clone(),
                bio: profile.bio.clone(),
                avatar: profile.avatar.clone(),
                accent: None,
            },
            profile.settings.clone().unwrap_or_default(),
        )),
        BootstrapOrigin::Linked { bundle } => {
            let card = bundle
                .profile
                .clone()
                .map(|profile| {
                    serde_json::from_value::<ContactProfile>(serde_json::Value::Object(profile))
                })
                .transpose()
                .map_err(BootstrapError::failed)?;
            let profile = card.map_or(
                SenderProfile {
                    name: String::new(),
                    bio: None,
                    avatar: None,
                    accent: None,
                },
                |card| SenderProfile {
                    name: card.name,
                    bio: card.bio,
                    avatar: card.avatar,
                    accent: card.accent,
                },
            );
            let settings = bundle.settings.as_ref();
            let reachability = settings
                .and_then(|settings| settings.get("reachability"))
                .cloned()
                .map(serde_json::from_value)
                .transpose()
                .map_err(BootstrapError::failed)?;
            let presence_audience = settings
                .and_then(|settings| settings.get("audience"))
                .map(crate::social::parse_presence_audience);
            Ok((
                profile,
                BootstrapSettings {
                    reachability,
                    presence_audience,
                },
            ))
        }
    }
}
