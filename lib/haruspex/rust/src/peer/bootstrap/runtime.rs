#[cfg(feature = "seal")]
use crate::peer::PeerChatOptions;
use ::iroh::SecretKey;

use crate::{
    devices::{DeviceLimits, DeviceOpStore, MemoryDeviceOpStore},
    peer::{
        avatar::{AvatarStore, MemoryAvatarStore},
        iroh_transport::grant_peer_core,
        PeerDeviceOptions, PeerOptions, PeerSyncOptions, RandomIds, SystemClock, Transport,
    },
    social::{
        ContactProfile, MemorySocialStore, PresenceAudience, Reachability, SenderProfile,
        SocialStore,
    },
};

use super::link::IrohLink;
#[cfg(test)]
use super::transport::endpoint_builder;
use super::transport::{DeferredIrohTransport, IrohEndpointOptions};
use super::*;

/// opens a returning identity or reports an empty installation without creating files or starting
/// iroh. a seed starts an identity in memory; use `configure` to replace ports otherwise.
pub async fn open_bootstrap(mut options: BootstrapOptions) -> Result<Bootstrap, BootstrapError> {
    let seed = options.seed.take();
    if seed.is_some() && !options.memory {
        return Err(BootstrapError::SeedRequiresMemory);
    }
    if seed.is_some() && options.configure.is_some() {
        return Err(BootstrapError::SeedPortsOverride);
    }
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
    let endpoint_options = IrohEndpointOptions::from(&options);
    let mut ports = BootstrapPorts::new(
        store,
        Arc::new(Runtime {
            options,
            clock: clock.clone(),
            seed: seed.clone(),
        }),
        clock,
    );
    ports.link = Some(Arc::new(IrohLink { endpoint_options }));
    ports.on_change = on_change;
    if let Some(configure) = configure {
        configure(&mut ports);
    }
    let bootstrap = Bootstrap::new(ports);
    if let Some(seed) = seed {
        bootstrap.open().await?;
        let selected = seed.profile();
        let mut profile = CreateIdentityInput::new(selected.name);
        profile.bio = Some(selected.bio);
        profile.settings = Some(selected.settings);
        bootstrap.create_identity(profile).await?;
    } else {
        bootstrap.open().await?;
    }
    Ok(bootstrap)
}

struct Runtime {
    options: BootstrapOptions,
    clock: Arc<dyn Clock>,
    seed: Option<Arc<dyn Seed>>,
}

pub(super) struct Stores {
    pub social: Arc<dyn SocialStore>,
    pub devices: Arc<dyn DeviceOpStore>,
    pub avatars: Arc<dyn AvatarStore>,
    #[cfg(feature = "seal")]
    pub seal: Option<Arc<dyn crate::seal::SealStore>>,
}

#[async_trait]
impl BootstrapRuntime for Runtime {
    async fn generate(&self) -> Result<[u8; 32], BootstrapError> {
        Ok(self
            .seed
            .as_ref()
            .map_or_else(|| SecretKey::generate().to_bytes(), |seed| seed.secret()))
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
                #[cfg(feature = "seal")]
                seal: if self.options.chat {
                    Some(Arc::new(crate::seal::MemorySealStore::default()))
                } else {
                    None
                },
            }
        } else {
            super::sqlite::stores(&self.options, &material.identity).await?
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
        // every identity's own peer core may write its friends dataset, seeded or not.
        grant_peer_core(stores.social.as_ref())
            .await
            .map_err(BootstrapError::failed)?;
        let (mut identity, settings) = profile(material)?;
        if let BootstrapOrigin::Linked { bundle } = &material.origin {
            if let Some(status) = &bundle.profile_status {
                PeerCore::seed_linked_status(
                    stores.social.as_ref(),
                    &identity,
                    status,
                    self.clock.now(),
                )
                .await
                .map_err(BootstrapError::failed)?;
            }
        }
        if let Some(seed) = &self.seed {
            identity.accent = Some(seed.profile().accent);
            seed.populate(
                &SeedStores {
                    social: &stores.social,
                },
                material,
                &identity,
                &self.clock,
            )
            .await?;
        }
        #[cfg(feature = "test-utils")]
        let linked_transport = linked_transport.or_else(|| self.options.test_transport.clone());
        let transport = linked_transport.unwrap_or_else(|| {
            Arc::new(DeferredIrohTransport::new(
                material.key,
                material.identity.clone(),
                IrohEndpointOptions::from(&self.options),
            ))
        });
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
        if let Some(authority) = &self.options.admin_authority {
            authority.bind(&mut options);
        }
        let mut devices = PeerDeviceOptions::new(material.identity.clone(), stores.devices);
        devices.sync = Some(PeerSyncOptions {
            app: self.options.app.clone(),
            ..Default::default()
        });
        options.devices = Some(devices);
        options.avatar_store = stores.avatars.clone();
        #[cfg(feature = "seal")]
        if let Some(seal_store) = stores.seal {
            let identity = material
                .identity
                .canonical_text()
                .map_err(BootstrapError::failed)?;
            let me = crate::seal::DeviceSeed {
                seed: material.key,
                identity,
            };
            let rng = crate::seal::SealRng::Seeded(*blake3::hash(&material.key).as_bytes());
            let seal = crate::peer::ManagedSeal::open(
                seal_store,
                me,
                crate::seal::SealOptions::default(),
                rng,
            )
            .await
            .map_err(BootstrapError::failed)?;
            options.chat = Some(PeerChatOptions::new(Arc::new(seal), None));
        }
        options.reachability = settings.reachability.unwrap_or(Reachability::Friends);
        options.initial_audience = settings
            .presence_audience
            .unwrap_or(PresenceAudience::Friends);
        options.on_change = self.options.on_change.clone();
        options.limits = self.options.limits;
        options.wipe = self.options.wipe.clone();
        options.relay = self.options.relay.clone();
        options.profile_disclosure = self.options.profile_disclosure.clone();
        if let Some(store) = &self.options.knock_store {
            options.knock_store = Some(store.clone());
        }
        let peer = PeerCore::open(options).map_err(BootstrapError::failed)?;
        if let Some(status) = self.seed.as_ref().and_then(|seed| seed.profile().status) {
            let patch = crate::peer::ProfilePatch {
                status: Some(Some(status)),
                ..Default::default()
            };
            if let Err(error) = peer.profile_update(patch).await {
                let _ = peer.shutdown().await;
                return Err(BootstrapError::failed(format!(
                    "could not seed profile: {error}"
                )));
            }
        }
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
                accent: profile.accent,
            },
            // the first-run answers are stored by `create_identity` through `settings_update`.
            BootstrapSettings::default(),
        )),
        BootstrapOrigin::Recovered { profile } => Ok((
            SenderProfile {
                name: profile.name.clone(),
                bio: profile.bio.clone(),
                avatar: None,
                accent: None,
            },
            BootstrapSettings::default(),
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
                    requests: None,
                },
            ))
        }
    }
}

#[cfg(all(test, feature = "test-utils"))]
#[path = "iroh_tests.rs"]
mod tests;
