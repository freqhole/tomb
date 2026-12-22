use serde_json::{json, Value};

use crate::{
    identity::PeerKey,
    peer::Transport,
    testing::peer::{Fields, LoopbackNetwork, ProbeView},
};

pub(super) async fn send(
    network: &LoopbackNetwork,
    from: &PeerKey,
    to: &PeerKey,
    args: &Fields,
) -> Result<ProbeView, String> {
    let kind = args.get("message").and_then(Value::as_str);
    if !matches!(kind, Some("hello" | "relay-put" | "pull")) {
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
    } else {
        let mut features = json!({"relay-items": 1});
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
