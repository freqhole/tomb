//! the `app_*` bridge methods: direct app data for the trusted shell. the app named here is a
//! namespace, not an identity. `app_send` answers `"delivered"`, `"unreachable"` or `"refused"`;
//! `app_subscribe` turns on `app.data` events for one app until `app_unsubscribe`.

use serde::Deserialize;
use serde_json::Value;

use crate::peer::{PeerCore, ScopedError};

use super::{json_value, params, person, BridgeError};

pub(super) async fn send(core: &PeerCore, value: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    struct Params {
        app: String,
        to: String,
        body: Value,
    }
    let Params { app, to, body } = params(value)?;
    json_value(core.for_app(app).send(&person(&to)?, body).await)
}

pub(super) async fn subscribe(
    core: &PeerCore,
    value: Value,
    on: bool,
) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    struct Params {
        app: String,
    }
    let Params { app } = params(value)?;
    core.forward_app_data(&app, on)
        .map_err(|error| match error {
            ScopedError::Failure {
                reason: "limit_reached",
            } => BridgeError::new("limit_reached", error),
            _ => BridgeError::new("refused", error),
        })?;
    Ok(Value::Null)
}
