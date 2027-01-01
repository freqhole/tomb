use serde_json::{json, Value};

use crate::{
    identity::PeerKey,
    peer::{avatar::hash, Stream, Transport},
    testing::peer::{Fields, LoopbackNetwork, ProbeView},
};

pub(super) const PICTURE: &str = "data:image/png;base64,AA==";

pub(super) fn ext_versions(value: &Value) -> String {
    value
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(key, value)| Some(format!("{key}:{}", value.get("v")?.as_f64()?)))
        .collect::<Vec<_>>()
        .join(",")
}

async fn exchange(stream: &dyn Stream, message: Value) -> Result<Option<Value>, String> {
    stream
        .send(serde_json::to_vec(&message).map_err(|error| error.to_string())?)
        .await
        .map_err(|error| error.to_string())?;
    stream
        .next_frame()
        .await
        .map_err(|error| error.to_string())?
        .map(|frame| serde_json::from_slice(&frame).map_err(|error| error.to_string()))
        .transpose()
}

pub(super) async fn avatar(
    network: &LoopbackNetwork,
    from: &PeerKey,
    to: &PeerKey,
) -> Result<Value, String> {
    let stream = network
        .probe_transport_for(from.clone())
        .dial(to)
        .await
        .map_err(|error| error.to_string())?;
    let result = async {
        let Some(hello) = exchange(
            stream.as_ref(),
            json!({
                "type": "hello", "v": 1, "nodeId": from,
                "capabilities": {"browse": "knock", "features": {"profile-avatar": 1}}
            }),
        )
        .await?
        else {
            return Ok(json!("silent"));
        };
        if hello["type"] != "hello-ok" {
            return Err("expected hello-ok".to_owned());
        }
        let reply = exchange(
            stream.as_ref(),
            json!({
                "type": "haruspex:avatar-request", "v": 1, "hash": hash(PICTURE)
            }),
        )
        .await?
        .filter(|value| value["type"] == "haruspex:avatar")
        .ok_or("expected a profile picture reply")?;
        Ok(json!({"advertised": hello.get("avatarBlobId").is_some(), "data": reply["data"]}))
    }
    .await;
    stream.close();
    result
}

pub(super) async fn profile(
    network: &LoopbackNetwork,
    from: &PeerKey,
    to: &PeerKey,
) -> Result<Value, String> {
    let stream = network
        .probe_transport_for(from.clone())
        .dial(to)
        .await
        .map_err(|error| error.to_string())?;
    let result = exchange(stream.as_ref(), json!({"type": "profile-request", "v": 1})).await;
    stream.close();
    match result? {
        None => Ok(json!("silent")),
        Some(reply) if reply["type"] == "profile-response" => Ok(json!({
            "name": reply["username"], "bio": reply["bio"], "avatar": reply["avatarDataUrl"],
            "accent": reply["accentColor"], "ext": ext_versions(&reply["ext"]),
            "status": reply["status"],
        })),
        Some(_) => Err("expected a profile response".to_owned()),
    }
}

pub(super) async fn relay(
    network: &LoopbackNetwork,
    from: &PeerKey,
    to: &PeerKey,
    message: Value,
    then: Option<Value>,
) -> Result<Value, String> {
    let stream = network
        .probe_transport_for(from.clone())
        .dial(to)
        .await
        .map_err(|error| error.to_string())?;
    let result = async {
        let hello = json!({
            "type": "hello", "v": 1, "nodeId": from,
            "capabilities": {"browse": "knock", "features": {"relay-items": 2}}
        });
        match exchange(stream.as_ref(), hello).await? {
            Some(reply) if reply["type"] == "hello-ok" => {}
            _ => return Ok(json!("silent")),
        }
        // with `then`, a frame the relay answers nothing to is followed on the same stream by
        // `then`; the first reply is recorded, so any answer to `message` would come first.
        let message = match then {
            Some(then) => {
                stream
                    .send(serde_json::to_vec(&message).map_err(|error| error.to_string())?)
                    .await
                    .map_err(|error| error.to_string())?;
                then
            }
            None => message,
        };
        Ok(exchange(stream.as_ref(), message)
            .await?
            .unwrap_or_else(|| json!("silent")))
    }
    .await;
    stream.close();
    result
}

/// sends one `app-added` inbox item claiming to come from `claim`, over a stream that carries
/// `from`'s real identity, and returns `taken`, the refusal code, or `silent`.
pub(super) async fn added(
    network: &LoopbackNetwork,
    from: &PeerKey,
    to: &PeerKey,
    claim: &PeerKey,
    app: &str,
    now: i64,
) -> Result<Value, String> {
    use crate::{
        identity::signing::base64url_encode,
        inbox::{inbox_deterministic_id, InboxAction, InboxItemDelivery, InboxSummary},
        protocol::{INBOX_FEATURE, INBOX_ITEM_KIND, INBOX_VERSION},
        record::canonical_json,
    };
    let text = |key: &PeerKey| key.canonical_text().map_err(|error| error.to_string());
    let source = format!("app-added:{app}:probe");
    let item = InboxItemDelivery {
        source_item_id: source.clone(),
        kind: "app-added".into(),
        app: app.to_owned(),
        from: claim.clone(),
        to: vec![to.clone()],
        summary: InboxSummary::new(app),
        offer: None,
        open: Vec::new(),
        actions: vec![InboxAction::Dismiss],
        expires_at: now + 86_400_000,
        ext: Default::default(),
        extra: Default::default(),
    };
    let item = serde_json::to_value(&item).map_err(|error| error.to_string())?;
    let payload = canonical_json(&item).map_err(|error| error.to_string())?;
    let id =
        inbox_deterministic_id(from, "app-added", &source).map_err(|error| format!("{error:?}"))?;
    let stream = network
        .probe_transport_for(from.clone())
        .dial(to)
        .await
        .map_err(|error| error.to_string())?;
    let result = async {
        let hello = json!({
            "type": "hello", "v": 1, "nodeId": text(from)?,
            "capabilities": {"browse": "knock", "features": {INBOX_FEATURE: INBOX_VERSION}}
        });
        match exchange(stream.as_ref(), hello).await? {
            Some(reply) if reply["type"] == "hello-ok" => {}
            _ => return Ok(json!("silent")),
        }
        let items = json!({"type": "haruspex:relay-items", "v": 1, "items": [{
            "id": id, "kind": INBOX_ITEM_KIND, "payload": base64url_encode(payload.as_bytes()),
        }]});
        Ok(match exchange(stream.as_ref(), items).await? {
            Some(reply) if reply["type"] == "haruspex:relay-taken" => json!("taken"),
            Some(reply) if reply["type"] == "error" => reply["code"].clone(),
            Some(reply) => reply,
            None => json!("silent"),
        })
    }
    .await;
    stream.close();
    result
}

pub(super) async fn send(
    network: &LoopbackNetwork,
    from: &PeerKey,
    to: &PeerKey,
    args: &Fields,
) -> Result<ProbeView, String> {
    let kind = args.get("message").and_then(Value::as_str);
    if !matches!(
        kind,
        Some("hello" | "relay-put" | "pull" | "device-link" | "knock")
    ) {
        return Err("unknown probe message".to_owned());
    }
    let count = match args.get("frames") {
        None => 1,
        Some(value) => value
            .as_u64()
            .filter(|count| (1..=250).contains(count))
            .ok_or("expected 1 to 250 probe frames")?,
    };
    let from_text = from.canonical_text().map_err(|error| error.to_string())?;
    let to_text = to.canonical_text().map_err(|error| error.to_string())?;
    let message = if kind == Some("relay-put") {
        json!({"type": "haruspex:relay-put", "v": 1, "kind": "app:probe", "target": to_text, "payload": "YQ"})
    } else if kind == Some("knock") {
        let scope = args
            .get("scope")
            .cloned()
            .unwrap_or_else(|| json!({"kind": "account"}));
        let mut request = json!({
            "type": "knock-request",
            "v": 1,
            "nodeId": from_text,
            "knockId": args.get("wireId").and_then(Value::as_str).unwrap_or("fixture-knock"),
            "message": "",
            "scope": scope,
        });
        if let Some(app) = args.get("app").and_then(Value::as_str) {
            request["app"] = json!(app);
        }
        request
    } else {
        let mut features = if kind == Some("device-link") {
            json!({"device-link": 1})
        } else {
            json!({"relay-items": 1})
        };
        if kind == Some("pull") {
            features["relay-pull"] = json!(1);
        }
        json!({"type": "hello", "v": 1, "nodeId": from_text, "capabilities": {"browse": "knock", "features": features}})
    };
    let frame = serde_json::to_vec(&message).map_err(|error| error.to_string())?;
    let transport = network.probe_transport_for(from.clone());
    let mut result = ProbeView::default();
    for _ in 0..count {
        let stream = transport
            .dial(to)
            .await
            .map_err(|error| format!("probe dial failed: {error}"))?;
        stream
            .send(frame.clone())
            .await
            .map_err(|error| error.to_string())?;
        let mut answered = false;
        while let Some(response) = stream
            .next_frame()
            .await
            .map_err(|error| error.to_string())?
        {
            answered = true;
            result.replies += 1;
            let response: Value =
                serde_json::from_slice(&response).map_err(|error| error.to_string())?;
            if response.get("type").and_then(Value::as_str) == Some("hello-ok")
                && response
                    .pointer("/capabilities/features/relay-pull")
                    .is_some()
            {
                result.pull_advertised = true;
            }
            if kind != Some("pull") {
                break;
            }
        }
        if kind == Some("pull") || !answered {
            result.closed += 1;
        }
        stream.close();
    }
    Ok(result)
}

pub(super) async fn groups(
    network: &LoopbackNetwork,
    from_device: &PeerKey,
    identity: &PeerKey,
    to: &PeerKey,
    messages: &[Value],
) -> Result<(), String> {
    let stream = network
        .probe_transport_for(from_device.clone())
        .dial(to)
        .await
        .map_err(|error| format!("group probe dial failed: {error}"))?;
    let hello = json!({
        "type": "hello",
        "v": 1,
        "nodeId": identity.canonical_text().map_err(|error| error.to_string())?,
        "capabilities": {
            "browse": "knock",
            "features": { "groups": 1 },
        },
    });
    let result = async {
        stream
            .send(serde_json::to_vec(&hello).map_err(|error| error.to_string())?)
            .await
            .map_err(|error| error.to_string())?;
        while let Some(frame) = stream
            .next_frame()
            .await
            .map_err(|error| error.to_string())?
        {
            let reply: Value = serde_json::from_slice(&frame).map_err(|error| error.to_string())?;
            if reply["type"] != "hello-ok" {
                continue;
            }
            for message in messages {
                stream
                    .send(serde_json::to_vec(message).map_err(|error| error.to_string())?)
                    .await
                    .map_err(|error| error.to_string())?;
            }
            break;
        }
        Ok(())
    }
    .await;
    stream.close();
    result
}
