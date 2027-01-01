use serde::Deserialize;
use serde_json::Value;

use crate::peer::{BackupReason, PeerBackupError, PeerCore};

use super::{
    json_value, params,
    wire::backup::{BridgeBackupCopyFound, BridgeBackupFile, BridgeBackupRestored},
    BridgeError,
};

pub(super) fn backup_error(error: PeerBackupError) -> BridgeError {
    let code = error.reason().map(BackupReason::code).unwrap_or("failed");
    BridgeError::new(code, error)
}

pub(super) async fn status(core: &PeerCore) -> Result<Value, BridgeError> {
    json_value(
        core.backup()
            .status()
            .await
            .map_err(|error| BridgeError::new("failed", error))?,
    )
}

pub(super) async fn enable(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize, Default)]
    struct Input {
        hub: Option<crate::identity::PeerKey>,
    }
    let hub = if input.is_null() {
        None
    } else {
        params::<Input>(input)?.hub
    };
    json_value(core.backup().enable(hub).await.map_err(backup_error)?)
}

pub(super) async fn disable(core: &PeerCore) -> Result<Value, BridgeError> {
    json_value(
        core.backup()
            .disable()
            .await
            .map_err(|error| BridgeError::new("failed", error))?,
    )
}

pub(super) async fn rotate(core: &PeerCore) -> Result<Value, BridgeError> {
    json_value(core.backup().rotate().await.map_err(backup_error)?)
}

pub(super) async fn restore(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    struct Input {
        code: String,
    }
    let Input { code } = params(input)?;
    json_value(BridgeBackupRestored::from(
        core.backup().restore(&code).await.map_err(backup_error)?,
    ))
}

pub(super) async fn usage(core: &PeerCore) -> Result<Value, BridgeError> {
    json_value(core.backup().usage().await.map_err(backup_error)?)
}

pub(super) async fn export_file(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Input {
        scope: crate::backup::BackupScope,
    }
    let Input { scope } = params(input)?;
    json_value(BridgeBackupFile::from(
        core.backup()
            .export_file(scope)
            .await
            .map_err(backup_error)?,
    ))
}

/// a backup file and its recovery code; the file is unpadded base64url text, as `export_file`
/// returns it.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct FileInput {
    file: String,
    code: String,
}

impl FileInput {
    pub(super) fn parse(input: Value) -> Result<(Vec<u8>, String), BridgeError> {
        let Self { file, code } = params(input)?;
        Ok((file_bytes(&file)?, code))
    }
}

pub(super) fn file_bytes(file: &str) -> Result<Vec<u8>, BridgeError> {
    let cap = crate::backup::BackupScope::Full.max_file_bytes();
    (file.len() <= cap.div_ceil(3) * 4)
        .then(|| crate::identity::signing::base64url_decode(file))
        .flatten()
        .ok_or_else(|| BridgeError::new("bad_request", "invalid backup file bytes"))
}

pub(super) async fn recovery_code(core: &PeerCore) -> Result<Value, BridgeError> {
    json_value(core.backup().recovery_code().await.map_err(backup_error)?)
}

pub(super) async fn new_recovery_code(core: &PeerCore) -> Result<Value, BridgeError> {
    json_value(
        core.backup()
            .new_recovery_code()
            .await
            .map_err(backup_error)?,
    )
}

pub(super) async fn revoke_recovery_code(core: &PeerCore) -> Result<Value, BridgeError> {
    json_value(
        core.backup()
            .revoke_recovery_code()
            .await
            .map_err(backup_error)?,
    )
}

pub(super) async fn import_file(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    let (bytes, code) = FileInput::parse(input)?;
    json_value(
        core.backup()
            .import_file(&bytes, &code)
            .await
            .map_err(backup_error)?,
    )
}

pub(super) async fn copies(core: &PeerCore) -> Result<Value, BridgeError> {
    json_value(core.backup().copies().await.map_err(backup_error)?)
}

pub(super) async fn set_copy(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Input {
        app: String,
        on: bool,
    }
    let Input { app, on } = params(input)?;
    json_value(
        core.backup()
            .set_copy(&app, on)
            .await
            .map_err(backup_error)?,
    )
}

pub(super) async fn refresh_copies(core: &PeerCore) -> Result<Value, BridgeError> {
    json_value(core.backup().refresh_copies().await.map_err(backup_error)?)
}

pub(super) async fn find_copy(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Input {
        code: String,
    }
    let Input { code } = params(input)?;
    json_value(BridgeBackupCopyFound::from(
        core.backup().find_copy(&code).await.map_err(backup_error)?,
    ))
}
