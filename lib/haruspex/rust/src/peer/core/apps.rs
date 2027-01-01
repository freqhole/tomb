use serde::{Deserialize, Serialize};

use crate::inbox::{
    AppDisplayError, AppEntry, AppPatch, AppRelay, AppVisibility, AppWrite, InboxStore,
    InboxStoreError, RegistryError, SocialInboxStore,
};

use super::settings::RelayUse;
use super::{settings, Context, PeerCore};

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize, zod_gen_derive::ZodSchema)]
#[non_exhaustive]
pub struct AppRegistration {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(
        default,
        deserialize_with = "AppVisibility::deserialize_optional",
        skip_serializing_if = "Option::is_none"
    )]
    pub visibility: Option<AppVisibility>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay: Option<AppRelay>,
    #[serde(default, rename = "relayUse")]
    pub relay_use: RelayUse,
}

impl AppRegistration {
    pub fn new(id: impl Into<String>, name: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            name: name.into(),
            description: None,
            icon: None,
            visibility: None,
            relay: None,
            relay_use: RelayUse::Use,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, thiserror::Error)]
#[serde(tag = "reason", rename_all = "snake_case")]
#[non_exhaustive]
pub enum AppError {
    #[error("{detail}")]
    InvalidApp { error: &'static str, detail: String },
    #[error("{detail}")]
    NotFound { detail: &'static str },
    #[error("{detail}")]
    Failed { detail: &'static str },
}

impl From<RegistryError> for AppError {
    fn from(error: RegistryError) -> Self {
        match error {
            RegistryError::InvalidDisplay(display) => {
                let error = match display {
                    AppDisplayError::DescriptionTooLong => "description-too-long",
                    AppDisplayError::DescriptionControlCharacter => "description-control-character",
                    AppDisplayError::IconNotDataUrl => "icon-not-data-url",
                    AppDisplayError::IconMimeNotAllowed => "icon-mime-not-allowed",
                    AppDisplayError::IconTooLarge => "icon-too-large",
                };
                Self::InvalidApp {
                    error,
                    detail: error.replace('-', " "),
                }
            }
            RegistryError::InvalidEntry => Self::InvalidApp {
                error: "invalid-entry",
                detail: "invalid app registration".into(),
            },
            RegistryError::NotFound => Self::NotFound {
                detail: "app not registered",
            },
            RegistryError::Store(error) => Self::Failed {
                detail: match error {
                    InboxStoreError::NotFound => "not-found",
                    InboxStoreError::IdCollision => "id-collision",
                    InboxStoreError::RevisionConflict => "revision-conflict",
                    InboxStoreError::InvalidItem => "invalid-item",
                    InboxStoreError::Unavailable => "unavailable",
                },
            },
            RegistryError::StaleVersion => Self::Failed {
                detail: "stale-version",
            },
            RegistryError::VersionConflict => Self::Failed {
                detail: "version-conflict",
            },
            RegistryError::HandlerConflict => Self::Failed {
                detail: "handler-conflict",
            },
        }
    }
}

/// the local app registry; registration does not grant access.
pub struct PeerApps<'a>(&'a Context);

impl PeerCore {
    pub fn apps(&self) -> PeerApps<'_> {
        PeerApps(&self.inner)
    }
}

impl Context {
    pub(super) fn inbox(&self) -> SocialInboxStore {
        SocialInboxStore::for_peer(self.options.store.clone())
    }

    pub(in crate::peer::core) async fn accept_app_access(
        &self,
        app: &str,
        authority: &crate::identity::PeerKey,
    ) -> Result<(), super::PeerError> {
        let registered = self
            .inbox()
            .write_app(AppWrite::Register {
                entry: AppEntry::new(app.to_owned(), app.to_owned(), 1),
                if_absent: true,
            })
            .await
            .map_err(|_| super::PeerError::Invalid("app registration failed"))?;
        if super::access::joined_apps::accept(self, authority, app).await? || registered {
            self.changed();
        }
        if let Some(ctx) = self.weak.upgrade() {
            ctx.fire(super::timers::Timer::RelayAppBind(
                app.to_owned(),
                authority.clone(),
            ));
        }
        Ok(())
    }
}

impl PeerApps<'_> {
    /// registers defaults without overwriting a live registration.
    pub async fn register(&self, app: AppRegistration) -> Result<(), AppError> {
        let mut entry = AppEntry::new(app.id, app.name, 1);
        entry.description = app.description;
        entry.icon = app.icon;
        entry.visibility = app.visibility;
        entry.relay = app.relay.map(|relay| AppRelay {
            key: relay.key,
            provides: false,
            checked_at: None,
        });
        self.write(AppWrite::Register {
            entry,
            if_absent: true,
        })
        .await
    }

    pub async fn list(&self) -> Result<Vec<AppRegistration>, AppError> {
        let relay_use = settings::load(self.0.options.store.as_ref())
            .await
            .map_err(|_| AppError::Failed { detail: "failed" })?
            .relay_use;
        let mut apps: Vec<_> = self
            .0
            .inbox()
            .list_apps()
            .await
            .map_err(RegistryError::Store)?
            .into_iter()
            .map(|app| AppRegistration {
                relay_use: relay_use
                    .get(app.app.as_str())
                    .copied()
                    .unwrap_or(RelayUse::Use),
                id: app.app,
                name: app.name,
                description: app.description,
                icon: app.icon,
                visibility: app.visibility,
                relay: app.relay,
            })
            .collect();
        apps.sort_by(|left, right| left.id.cmp(&right.id));
        Ok(apps)
    }

    /// omitted fields are kept; a blank description or null icon clears that field.
    pub async fn update(&self, id: String, patch: AppPatch) -> Result<(), AppError> {
        self.write(AppWrite::Update { id, patch }).await
    }

    /// removes only the registration, without touching its inbox items or mute state.
    pub async fn remove(&self, id: String) -> Result<(), AppError> {
        self.write(AppWrite::Remove { id }).await
    }

    pub async fn set_relay_use(&self, app: &str, relay_use: RelayUse) -> Result<(), AppError> {
        if !self
            .0
            .inbox()
            .list_apps()
            .await
            .map_err(RegistryError::Store)?
            .iter()
            .any(|entry| entry.app == app)
        {
            return Err(AppError::NotFound {
                detail: "app not registered",
            });
        }
        settings::set_relay_use(self.0, app, relay_use)
            .await
            .map_err(|_| AppError::Failed { detail: "failed" })
    }

    async fn write(&self, write: AppWrite) -> Result<(), AppError> {
        if self.0.inbox().write_app(write).await? {
            self.0.changed();
        }
        Ok(())
    }
}
