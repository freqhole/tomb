use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{
    identity::PeerKey,
    peer::{ConsentAccess, ConsentScopes, KnockAnswer, KnockAnswerOptions, KnockError, PeerCore},
    protocol::kinds::knock::WireKnockScope,
    social::ProfileStatus,
};

use super::{
    app_done, app_result, json_value, params, person,
    wire::{BridgeConsentPending, Failure, Success},
    BridgeError,
};

pub(super) async fn invite(
    core: &PeerCore,
    input: Value,
    redeem: bool,
) -> Result<Value, BridgeError> {
    let input =
        params(input).map_err(|_| BridgeError::new("bad_request", "invalid invite request"))?;
    let result = if redeem {
        core.invites().redeem(input).await
    } else {
        core.invites().inspect(input).await
    };
    json_value(result.map_err(|_| BridgeError::new("failed", "invite operation failed"))?)
}

fn knock_result<T, S: Serialize>(
    result: Result<T, KnockError>,
    success: impl FnOnce(T) -> S,
) -> Result<Value, BridgeError> {
    match result {
        Ok(value) => json_value(success(value)),
        Err(error) => json_value(Failure::new(error)),
    }
}

pub(super) async fn knock(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Input {
        to: String,
        scope: WireKnockScope,
        #[serde(default)]
        message: String,
        #[serde(default)]
        app: Option<String>,
    }
    let Input {
        to,
        scope,
        message,
        app,
    } = params(input)?;
    let target = person(&to)?;
    let scope = scope.to_store();
    let result = match app {
        Some(app) => {
            core.access()
                .knock_for_app(&app, &target, scope, message)
                .await
        }
        None => core.access().knock(&target, scope, message).await,
    };
    knock_result(result, Success::new)
}

pub(super) async fn answer(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Input {
        id: uuid::Uuid,
        decision: KnockAnswer,
        #[serde(default)]
        options: KnockAnswerOptions,
    }
    let Input {
        id,
        decision,
        options,
    } = params(input)?;
    knock_result(
        core.access().respond_to_knock(id, decision, options).await,
        |()| json!({"ok": true}),
    )
}

pub(super) async fn request(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Input {
        app: String,
        scopes: ConsentScopes,
        reason: String,
        #[serde(default)]
        relay: Option<PeerKey>,
    }
    let Input {
        app,
        scopes,
        reason,
        relay,
    } = params(input)?;
    app_result(
        core.consent().request(app, scopes, reason, relay).await,
        |id| Success::new(BridgeConsentPending::new(id)),
    )
}

pub(super) async fn grant(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Input {
        id: String,
        access: ConsentAccess,
        expires_at: Option<i64>,
    }
    let Input {
        id,
        access,
        expires_at,
    } = params(input)?;
    app_done(core.consent().grant(&id, access, expires_at).await)
}

pub(super) async fn decline(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Input {
        id: String,
    }
    let Input { id } = params(input)?;
    app_done(core.consent().decline(&id).await)
}

pub(super) async fn revoke(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Input {
        app: String,
    }
    let Input { app } = params(input)?;
    app_done(core.consent().revoke(&app).await)
}

pub(super) async fn set_activity(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Input {
        app: String,
        enabled: bool,
    }
    let Input { app, enabled } = params(input)?;
    app_done(core.consent().set_activity(&app, enabled).await)
}

pub(super) async fn get_activity(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Input {
        app: String,
    }
    let Input { app } = params(input)?;
    app_result(core.consent().get_activity(&app).await, Success::new)
}

/// host-only call: the host binds `app` to its app principal; peer consent is checked for that id.
pub(super) async fn set_status(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Input {
        app: String,
        status: Option<ProfileStatus>,
    }
    let Input { app, status } = params(input)?;
    match core.for_app(app).set_status(status).await {
        Ok(()) => Ok(json!({ "ok": true })),
        Err(error) => json_value(Failure::new(error)),
    }
}
