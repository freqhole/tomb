use serde::{Deserialize, Deserializer};

use crate::identity::PeerKey;

use super::{normalize_app_entry, AppEntry, AppRelay, AppVisibility, RegistryError};

#[derive(Debug, Clone, Default, Deserialize)]
#[non_exhaustive]
pub struct AppPatch {
    pub name: Option<String>,
    pub description: Option<String>,
    #[serde(default, deserialize_with = "present_icon")]
    pub icon: Option<Option<String>>,
    #[serde(default, deserialize_with = "AppVisibility::deserialize_optional")]
    pub visibility: Option<AppVisibility>,
}

fn present_icon<'de, D: Deserializer<'de>>(value: D) -> Result<Option<Option<String>>, D::Error> {
    Option::deserialize(value).map(Some)
}

/// a registry change decided against the current entry in the store's transaction.
#[derive(Debug, Clone)]
#[non_exhaustive]
pub enum AppWrite {
    Register {
        entry: AppEntry,
        if_absent: bool,
    },
    Update {
        id: String,
        patch: AppPatch,
    },
    RefreshRelay {
        id: String,
        expected_key: Option<PeerKey>,
        relay: AppRelay,
    },
    Remove {
        id: String,
    },
}

pub(crate) enum AppChange {
    Unchanged,
    Save(Box<AppEntry>),
    Remove,
}

impl AppWrite {
    pub(crate) fn id(&self) -> &str {
        match self {
            Self::Register { entry, .. } => &entry.app,
            Self::Update { id, .. } | Self::RefreshRelay { id, .. } | Self::Remove { id } => id,
        }
    }

    pub(crate) fn validate(&mut self) -> Result<(), RegistryError> {
        match self {
            Self::Register { entry, .. } => normalize_app_entry(entry),
            _ if self.id().is_empty() => Err(RegistryError::InvalidEntry),
            _ => Ok(()),
        }
    }

    pub(crate) fn decide(self, previous: Option<AppEntry>) -> Result<AppChange, RegistryError> {
        match self {
            Self::Register { entry, if_absent } => {
                if let Some(previous) = previous {
                    if if_absent || entry == previous {
                        return Ok(AppChange::Unchanged);
                    }
                    if entry.version <= previous.version {
                        return Err(if entry.version < previous.version {
                            RegistryError::StaleVersion
                        } else {
                            RegistryError::VersionConflict
                        });
                    }
                }
                Ok(AppChange::Save(Box::new(entry)))
            }
            Self::Update { patch, .. } => {
                let mut entry = previous.ok_or(RegistryError::NotFound)?;
                if let Some(name) = patch.name {
                    entry.name = name;
                }
                if let Some(description) = patch.description {
                    entry.description = Some(description);
                }
                if let Some(icon) = patch.icon {
                    entry.icon = icon;
                }
                if let Some(visibility) = patch.visibility {
                    entry.visibility = Some(visibility);
                }
                entry.version = entry
                    .version
                    .checked_add(1)
                    .ok_or(RegistryError::InvalidEntry)?;
                normalize_app_entry(&mut entry)?;
                Ok(AppChange::Save(Box::new(entry)))
            }
            Self::RefreshRelay {
                expected_key,
                relay,
                ..
            } => {
                let Some(mut entry) = previous else {
                    return Ok(AppChange::Unchanged);
                };
                if entry.relay.as_ref().map(|current| &current.key) != expected_key.as_ref() {
                    return Ok(AppChange::Unchanged);
                }
                entry.relay = Some(relay);
                entry.version = entry
                    .version
                    .checked_add(1)
                    .ok_or(RegistryError::InvalidEntry)?;
                Ok(AppChange::Save(Box::new(entry)))
            }
            Self::Remove { .. } => Ok(if previous.is_some() {
                AppChange::Remove
            } else {
                AppChange::Unchanged
            }),
        }
    }
}
