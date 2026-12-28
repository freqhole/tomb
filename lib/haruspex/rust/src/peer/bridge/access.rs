use serde::Deserialize;
use serde_json::{json, Value};

use crate::{
    knock::KnockRecord,
    peer::{ConsentAccess, ConsentScopes, KnockAnswer, KnockAnswerOptions, KnockError, PeerCore},
    protocol::kinds::knock::WireKnockScope,
    social::ProfileStatus,
};

use super::{app_done, app_result, params, person, BridgeError};

pub(super) fn knock_record(row: &KnockRecord) -> Value {
    json!({
        "id": row.id, "nodeId": row.node_id, "direction": row.direction,
        "scope": WireKnockScope::from_store(row.scope.clone()), "message": row.message,
        "status": row.status, "createdAt": row.created_at.saturating_mul(1000),
        "processedAt": row.processed_at.map(|at| at.saturating_mul(1000)),
        "processedBy": row.processed_by,
        "decisions": row.decisions.iter().map(|decision| json!({
            "byNodeId": decision.by_node_id, "outcome": decision.outcome,
            "grantedRole": decision.granted_role, "at": decision.at.saturating_mul(1000),
        })).collect::<Vec<_>>(),
    })
}

fn knock_result<T>(result: Result<T, KnockError>, success: impl FnOnce(T) -> Value) -> Value {
    match result {
        Ok(value) => success(value),
        Err(error) => {
            let mut failure = json!(error);
            failure["ok"] = json!(false);
            failure
        }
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
    Ok(knock_result(
        result,
        |value| json!({ "ok": true, "value": value }),
    ))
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
    Ok(knock_result(
        core.access().respond_to_knock(id, decision, options).await,
        |()| json!({"ok": true}),
    ))
}

pub(super) async fn request(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Input {
        app: String,
        scopes: ConsentScopes,
        reason: String,
    }
    let Input {
        app,
        scopes,
        reason,
    } = params(input)?;
    Ok(app_result(
        core.consent().request(app, scopes, reason).await,
        |id| json!({ "ok": true, "value": { "id": id, "status": "pending" } }),
    ))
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
    Ok(app_done(
        core.consent().grant(&id, access, expires_at).await,
    ))
}

pub(super) async fn decline(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Input {
        id: String,
    }
    let Input { id } = params(input)?;
    Ok(app_done(core.consent().decline(&id).await))
}

pub(super) async fn revoke(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Input {
        app: String,
    }
    let Input { app } = params(input)?;
    Ok(app_done(core.consent().revoke(&app).await))
}

pub(super) async fn set_activity(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Input {
        app: String,
        enabled: bool,
    }
    let Input { app, enabled } = params(input)?;
    Ok(app_done(core.consent().set_activity(&app, enabled).await))
}

pub(super) async fn get_activity(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Input {
        app: String,
    }
    let Input { app } = params(input)?;
    Ok(app_result(
        core.consent().get_activity(&app).await,
        |value| json!({ "ok": true, "value": value }),
    ))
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
    Ok(match core.for_app(app).set_status(status).await {
        Ok(()) => json!({ "ok": true }),
        Err(error) => {
            let mut value = json!(error);
            value["ok"] = json!(false);
            value
        }
    })
}
