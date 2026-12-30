use serde::Deserialize;
use serde_json::Value;

use crate::peer::{PeerCore, ShareDraft, ShareFailure, ShareFilter};

use super::{json_value, notifications::result, params, BridgeError};

#[derive(Deserialize)]
struct Entry {
    id: String,
}

pub(super) async fn list(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    let filter = if input.is_null() {
        ShareFilter::default()
    } else {
        params(input)?
    };
    json_value(core.shares().list(filter).await?)
}

pub(super) async fn mark_read(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    let Entry { id } = params(input)?;
    result(core.shares().mark_read(&id).await)
}

pub(super) async fn dismiss(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    let Entry { id } = params(input)?;
    result(core.shares().dismiss(&id).await)
}

pub(super) async fn restore(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    let Entry { id } = params(input)?;
    result(core.shares().restore(&id).await)
}

pub(super) async fn send(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    struct Input {
        draft: ShareDraft,
    }
    let Input { draft } =
        serde_json::from_value(input).map_err(|error| BridgeError::new("invalid_share", error))?;
    match core.shares().send(draft).await {
        Ok(output) => json_value(output),
        Err(ShareFailure::LimitReached(limit)) => Err(BridgeError::limit_reached(limit)),
        Err(error) => Err(BridgeError::new(error.code(), error)),
    }
}
