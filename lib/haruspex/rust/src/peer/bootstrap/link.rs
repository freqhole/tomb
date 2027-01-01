use serde::Serialize;
use tokio::sync::oneshot;

use crate::{
    devices::{link::NewDevicePhase, MemoryDeviceOpStore},
    error::StoreError,
    peer::{LinkBundleImport, LinkHost, LinkHostOptions, LinkHostResult, NewDeviceLink},
};

use super::*;

#[cfg(feature = "iroh")]
pub(super) struct IrohLink {
    pub(super) endpoint_options: super::transport::IrohEndpointOptions,
}

#[cfg(feature = "iroh")]
#[async_trait]
impl BootstrapLink for IrohLink {
    async fn prepare(&self, key: &[u8; 32]) -> Result<Arc<dyn Transport>, BootstrapError> {
        let endpoint = super::transport::endpoint_builder(&self.endpoint_options, key)
            .bind()
            .await
            .map_err(BootstrapError::failed)?;
        let signer = Ed25519Signer::from_seed(key);
        Ok(Arc::new(
            crate::peer::IrohTransport::new(endpoint, signer.key().clone(), None)
                .map_err(BootstrapError::failed)?,
        ))
    }
}

#[derive(Clone, Serialize)]
#[non_exhaustive]
pub struct BootstrapOffer {
    pub text: String,
    pub phase: NewDevicePhase,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub words: Option<[&'static str; 4]>,
}

pub(super) struct Attempt {
    controls: Mutex<Option<NewDeviceLink>>,
    cancelled: watch::Sender<bool>,
    done: watch::Sender<Option<Result<(), BootstrapError>>>,
}

impl Bootstrap {
    pub async fn connect_existing(&self) -> Result<String, BootstrapError> {
        self.connect_existing_with_profile(Default::default()).await
    }

    pub async fn connect_existing_with_profile(
        &self,
        mut draft: crate::peer::ProfilePatch,
    ) -> Result<String, BootstrapError> {
        draft.ext = None;
        let active = self.begin()?;
        self.require_empty()?;
        let link = self
            .0
            .ports
            .link
            .clone()
            .ok_or(BootstrapError::LinkUnavailable)?;
        let attempt = Arc::new(Attempt {
            controls: Mutex::default(),
            cancelled: watch::Sender::new(false),
            done: watch::Sender::new(None),
        });
        *self.0.attempt.lock().unwrap() = Some(attempt.clone());
        self.publish(BootstrapState::Linking { offer: None });
        let (opened, offer) = oneshot::channel();
        let bootstrap = self.clone();
        let worker = attempt.clone();
        tokio::spawn(async move {
            let result = bootstrap.run_link(link, &worker, opened, draft).await;
            *bootstrap.0.attempt.lock().unwrap() = None;
            let result = bootstrap.finish(result);
            drop(active);
            worker.done.send_replace(Some(result));
        });
        match offer.await {
            Ok(text) => Ok(text),
            Err(_) => {
                let result = completed(&attempt).await;
                result.and(Err(BootstrapError::Busy))
            }
        }
    }

    pub fn confirm_link(&self, accepted: bool) -> Result<(), BootstrapError> {
        self.confirm_offer(None, accepted)
    }

    pub(crate) fn confirm_offer(
        &self,
        offer: Option<&str>,
        accepted: bool,
    ) -> Result<(), BootstrapError> {
        let attempt = self.0.attempt.lock().unwrap();
        let attempt = attempt.as_ref().ok_or(BootstrapError::Busy)?;
        let controls = attempt.controls.lock().unwrap();
        if *attempt.cancelled.borrow()
            || offer.is_some_and(|text| {
                !matches!(self.state(), BootstrapState::Linking {
                offer: Some(current)
            } if current.text == text)
            })
            || !controls.as_ref().is_some_and(|link| link.confirm(accepted))
        {
            return Err(BootstrapError::Busy);
        }
        Ok(())
    }

    pub async fn cancel(&self) -> Result<(), BootstrapError> {
        let attempt = self.0.attempt.lock().unwrap().clone();
        let Some(attempt) = attempt else {
            return self.begin().map(|_| ());
        };
        {
            let controls = attempt.controls.lock().unwrap();
            if !*attempt.cancelled.borrow() {
                if controls.as_ref().is_some_and(|link| !link.cancel()) {
                    return Err(BootstrapError::Busy);
                }
                attempt.cancelled.send_replace(true);
            }
        }
        completed(&attempt).await
    }

    async fn run_link(
        &self,
        link: Arc<dyn BootstrapLink>,
        attempt: &Attempt,
        opened: oneshot::Sender<String>,
        draft: crate::peer::ProfilePatch,
    ) -> Result<BootstrapState, BootstrapError> {
        let ports = &self.0.ports;
        let mut cancelled = attempt.cancelled.subscribe();
        let prepared = tokio::select! {
            biased;
            _ = cancelled.wait_for(|cancelled| *cancelled) => return Ok(BootstrapState::Empty),
            result = async {
                if ports.store.find().await?.is_some() { return Err(BootstrapError::IdentityExists); }
                let key = ports.runtime.generate().await?;
                let transport = link.prepare(&key).await?;
                Ok((key, transport))
            } => result,
        };
        let (key, transport) = prepared?;
        let signer = Arc::new(Ed25519Signer::from_seed(&key));
        let installer = Arc::new(Install {
            key,
            store: ports.store.clone(),
            exclusive: ports.exclusive.clone(),
            saved: Mutex::default(),
        });
        let mut options = LinkHostOptions::new(
            transport.clone(),
            signer,
            ports.clock.clone(),
            Arc::new(MemoryDeviceOpStore::default()),
        );
        options.import_bundle = Some(installer.clone());
        let mut host = LinkHost::open(options).map_err(BootstrapError::failed)?;
        let (text, link) = host
            .open_offer(Default::default())
            .map_err(BootstrapError::failed)?;
        {
            let mut controls = attempt.controls.lock().unwrap();
            if *attempt.cancelled.borrow() {
                return Ok(BootstrapState::Empty);
            }
            *controls = Some(link.clone());
        }
        let mut updates = link.subscribe();
        let show = || {
            self.publish(BootstrapState::Linking {
                offer: Some(BootstrapOffer {
                    text: text.clone(),
                    phase: link.state().phase,
                    words: link.words(),
                }),
            })
        };
        show();
        let _ = opened.send(text.clone());
        let result = link.wait_for_result();
        tokio::pin!(result);
        let outcome = loop {
            tokio::select! {
                outcome = &mut result => break outcome,
                update = updates.changed() => {
                    if update.is_ok() && !*attempt.cancelled.borrow() { show(); }
                }
            }
        };
        host.stop();
        if *attempt.cancelled.borrow() {
            return Ok(BootstrapState::Empty);
        }
        let saved = installer.saved.lock().unwrap().take();
        if let Some(Err(error)) = saved {
            return Err(error);
        }
        outcome.map_err(BootstrapError::failed)?;
        let material =
            saved.ok_or_else(|| BootstrapError::failed("link did not persist material"))??;
        let ready = self.start(&material, Some(transport)).await?;
        if let BootstrapState::Ready { peer } = &ready {
            let installed = async {
                let has_text =
                    |text: Option<&str>| text.is_some_and(|text| !text.trim().is_empty());
                if !has_text(draft.name.as_deref())
                    && !has_text(draft.bio.as_ref().and_then(|bio| bio.as_deref()))
                    && !draft.avatar.as_ref().is_some_and(Option::is_some)
                    && draft.accent.flatten().is_none()
                    && !draft.status.as_ref().is_some_and(Option::is_some)
                {
                    return Ok(());
                }
                let adopted = peer.profile_get().await?;
                let card = adopted.card;
                if !has_text(Some(&card.name))
                    && !has_text(card.bio.as_deref())
                    && card.avatar.is_none()
                    && card.accent.is_none()
                    && adopted.status.is_none()
                {
                    peer.prime_profile_sync().await?;
                    peer.profile_update(draft).await?;
                }
                Ok::<_, crate::peer::PeerError>(())
            }
            .await;
            if let Err(error) = installed {
                let _ = peer.shutdown().await;
                return Err(BootstrapError::failed(error));
            }
        }
        Ok(ready)
    }
}

async fn completed(attempt: &Attempt) -> Result<(), BootstrapError> {
    let mut done = attempt.done.subscribe();
    let result = done
        .wait_for(Option::is_some)
        .await
        .map_err(BootstrapError::failed)?;
    result.clone().expect("completion has a result")
}

struct Install {
    key: [u8; 32],
    store: Arc<dyn BootstrapStore>,
    exclusive: Arc<tokio::sync::Mutex<()>>,
    saved: Mutex<Option<Result<BootstrapMaterial, BootstrapError>>>,
}

#[async_trait]
impl LinkBundleImport for Install {
    async fn import(&self, linked: &LinkHostResult) -> Result<(), StoreError> {
        let result = async {
            let identity = linked.devices.identity.clone();
            let ops = linked
                .devices
                .ops
                .list(&identity)
                .await
                .map_err(BootstrapError::failed)?;
            let material = BootstrapMaterial {
                key: self.key,
                identity,
                ops,
                origin: BootstrapOrigin::Linked {
                    bundle: linked.bundle.clone(),
                },
            };
            let _exclusive = self.exclusive.lock().await;
            self.store.create_if_absent(&material).await?;
            Ok(material)
        }
        .await;
        let outcome = result
            .as_ref()
            .map(|_| ())
            .map_err(|error: &BootstrapError| StoreError::Conflict(error.to_string()));
        *self.saved.lock().unwrap() = Some(result);
        outcome
    }
}
