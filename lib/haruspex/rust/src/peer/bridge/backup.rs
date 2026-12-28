use serde::Deserialize;
use serde_json::Value;

use crate::peer::{BackupReason, PeerBackupError, PeerCore};

use super::{json_value, params, wire::backup::BridgeBackupRestored, BridgeError};

fn backup_error(error: PeerBackupError) -> BridgeError {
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
