use std::sync::Arc;

use crate::{
    devices::sqlite::SqliteDeviceOpStore,
    identity::PeerKey,
    peer::avatar::sqlite::SqliteAvatarStore,
    social::SqliteSocialStore,
    sqlite::{open_at, DEFAULT_DB_FILENAME},
};

use super::{runtime::Stores, BootstrapError, BootstrapOptions};

pub(super) async fn stores(
    options: &BootstrapOptions,
    identity: &PeerKey,
) -> Result<Stores, BootstrapError> {
    let default = options.data_dir.join(DEFAULT_DB_FILENAME);
    let social = options.paths.social.as_ref().unwrap_or(&default);
    let devices = options.paths.devices.as_ref().unwrap_or(&default);
    let avatars = options.paths.avatars.as_ref().unwrap_or(&default);
    #[cfg(feature = "seal")]
    let seal = options.paths.seal.as_ref().unwrap_or(&default);
    let social_db = open_at(social).await.map_err(BootstrapError::failed)?;
    let devices_db = if devices == social {
        social_db.clone()
    } else {
        open_at(devices).await.map_err(BootstrapError::failed)?
    };
    let avatars_db = if avatars == social {
        social_db.clone()
    } else if avatars == devices {
        devices_db.clone()
    } else {
        open_at(avatars).await.map_err(BootstrapError::failed)?
    };
    #[cfg(feature = "seal")]
    let seal_store = if options.chat {
        let seal_db = if seal == social {
            social_db.clone()
        } else if seal == devices {
            devices_db.clone()
        } else if seal == avatars {
            avatars_db.clone()
        } else {
            open_at(seal).await.map_err(BootstrapError::failed)?
        };
        Some(Arc::new(crate::seal::sqlite::SqliteSealStore::new(seal_db))
            as Arc<dyn crate::seal::SealStore>)
    } else {
        None
    };
    Ok(Stores {
        social: Arc::new(
            SqliteSocialStore::new(social_db, identity.clone()).map_err(BootstrapError::failed)?,
        ),
        devices: Arc::new(SqliteDeviceOpStore::new(devices_db)),
        avatars: Arc::new(SqliteAvatarStore::new(avatars_db)),
        #[cfg(feature = "seal")]
        seal: seal_store,
    })
}
