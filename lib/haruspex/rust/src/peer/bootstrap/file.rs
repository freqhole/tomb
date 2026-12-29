use std::{
    fs::{self, File, OpenOptions},
    io::{self, BufReader, Write},
    path::{Path, PathBuf},
};

use super::*;

pub struct FileBootstrapStore {
    path: PathBuf,
}

impl FileBootstrapStore {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }
}

#[async_trait]
impl BootstrapStore for FileBootstrapStore {
    async fn find(&self) -> Result<Option<BootstrapMaterial>, BootstrapError> {
        let path = self.path.clone();
        tokio::task::spawn_blocking(move || read(&path))
            .await
            .map_err(BootstrapError::failed)?
    }

    async fn create_if_absent(&self, material: &BootstrapMaterial) -> Result<(), BootstrapError> {
        let path = self.path.clone();
        let material = material.clone();
        tokio::task::spawn_blocking(move || create(&path, &material))
            .await
            .map_err(BootstrapError::failed)?
    }
}

fn read(path: &Path) -> Result<Option<BootstrapMaterial>, BootstrapError> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() => metadata,
        Ok(_) => {
            return Err(BootstrapError::failed(
                "identity key path is not a regular file",
            ))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(BootstrapError::failed(error)),
    };
    let file = File::open(path).map_err(BootstrapError::failed)?;
    let opened = file.metadata().map_err(BootstrapError::failed)?;
    if !opened.is_file() {
        return Err(BootstrapError::failed(
            "identity key path is not a regular file",
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let current = fs::symlink_metadata(path).map_err(BootstrapError::failed)?;
        if [metadata, current]
            .iter()
            .any(|entry| entry.dev() != opened.dev() || entry.ino() != opened.ino())
        {
            return Err(BootstrapError::failed(
                "identity key path changed while opening",
            ));
        }
        if opened.mode() & 0o777 != 0o600 {
            file.set_permissions(fs::Permissions::from_mode(0o600))
                .map_err(BootstrapError::failed)?;
        }
    }
    #[cfg(not(unix))]
    drop(metadata);
    serde_json::from_reader(BufReader::new(file))
        .map(Some)
        .map_err(BootstrapError::failed)
}

fn create(path: &Path, material: &BootstrapMaterial) -> Result<(), BootstrapError> {
    let parent = path
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    fs::create_dir_all(parent).map_err(BootstrapError::failed)?;
    let staging = parent.join(format!(".bootstrap-{}.tmp", uuid::Uuid::new_v4()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&staging).map_err(BootstrapError::failed)?;
    // a racing reader can only see a complete record.
    let publish = || {
        serde_json::to_writer(&mut file, material).map_err(BootstrapError::failed)?;
        file.flush()
            .and_then(|()| file.sync_all())
            .map_err(BootstrapError::failed)?;
        drop(file);
        match fs::hard_link(&staging, path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                Err(BootstrapError::IdentityExists)
            }
            Err(error) => Err(BootstrapError::failed(error)),
        }
    };
    let result = publish();
    if let Err(error) = fs::remove_file(&staging) {
        tracing::error!(
            code = "identity.staging_remove_failed",
            "could not remove staged identity key"
        );
        return result.and(Err(BootstrapError::failed(error)));
    }
    #[cfg(unix)]
    if result.is_ok() {
        File::open(parent)
            .and_then(|dir| dir.sync_all())
            .map_err(BootstrapError::failed)?;
    }
    result
}
