//! direct app data scenario commands: `subscribeAppData {app, refused?}` keeps every frame the
//! app receives, `sendAppData {app, to, body, result, times?}` checks how each direct send ended,
//! and `probeAppData {to, app, body?, fields?, bytes?}` writes one raw app data frame from this
//! peer's key (extra `fields` such as a forged `from`, or padding up to `bytes`). the view reports
//! what was received, with cast names, and the app data and over-cap frame drop counts.

use std::sync::{Arc, Mutex as SyncMutex};

use serde_json::{json, Map, Value};

use crate::{
    identity::PeerKey,
    peer::{Cancel, PeerCore, PeerFinding, Transport},
    testing::peer::{Fields, LoopbackNetwork},
};

use super::{display, name_of};

const COMMANDS: &[&str] = &["subscribeAppData", "sendAppData", "probeAppData"];

pub(super) fn is_command(command: &str) -> bool {
    COMMANDS.contains(&command)
}

#[derive(Default)]
pub(super) struct Received {
    frames: Arc<SyncMutex<Vec<Value>>>,
    subscriptions: SyncMutex<Vec<Cancel>>,
}

impl Received {
    pub(super) async fn command(
        &self,
        core: &PeerCore,
        network: &LoopbackNetwork,
        local: &PeerKey,
        command: &str,
        args: &Fields,
        key: impl Fn(&str) -> Result<PeerKey, String>,
    ) -> Result<(), String> {
        let app = args
            .get("app")
            .and_then(Value::as_str)
            .ok_or("missing app")?;
        let body = match args.get("pad").and_then(Value::as_u64) {
            Some(pad) => json!("x".repeat(usize::try_from(pad).map_err(display)?)),
            None => args.get("body").cloned().unwrap_or(Value::Null),
        };
        match command {
            "subscribeAppData" => {
                let frames = Arc::downgrade(&self.frames);
                let subscribed = core.for_app(app).subscribe(Arc::new(move |data| {
                    if let (Some(frames), Ok(from)) = (frames.upgrade(), name_of(&data.from)) {
                        frames
                            .lock()
                            .unwrap()
                            .push(json!({ "app": data.app, "from": from, "body": data.body }));
                    }
                }));
                let refused = subscribed
                    .as_ref()
                    .err()
                    .map(|error| json!(error)["reason"].clone());
                if refused.as_ref() != args.get("refused") {
                    return Err(format!(
                        "expected refusal {:?}, got {refused:?}",
                        args.get("refused")
                    ));
                }
                if let Ok(cancel) = subscribed {
                    self.subscriptions.lock().unwrap().push(cancel);
                }
            }
            "sendAppData" => {
                let to = key("to")?;
                let times = args.get("times").and_then(Value::as_u64).unwrap_or(1);
                for _ in 0..times {
                    let result = json!(core.for_app(app).send(&to, body.clone()).await);
                    if Some(&result) != args.get("result") {
                        return Err(format!("expected {:?}, got {result}", args.get("result")));
                    }
                }
            }
            _ => {
                let mut frame = Map::new();
                frame.insert("type".to_owned(), json!(format!("{app}:data")));
                frame.insert("v".to_owned(), json!(1));
                frame.insert("body".to_owned(), body);
                if let Some(fields) = args.get("fields").and_then(Value::as_object) {
                    frame.extend(fields.clone());
                }
                let mut bytes = serde_json::to_vec(&frame).map_err(display)?;
                if let Some(size) = args.get("bytes").and_then(Value::as_u64) {
                    let size = usize::try_from(size).map_err(display)?;
                    frame.insert("pad".to_owned(), json!(""));
                    let base = serde_json::to_vec(&frame).map_err(display)?.len();
                    frame.insert(
                        "pad".to_owned(),
                        json!("x".repeat(size.saturating_sub(base))),
                    );
                    bytes = serde_json::to_vec(&frame).map_err(display)?;
                    if bytes.len() != size {
                        return Err(format!("cannot pad an app data frame to {size} bytes"));
                    }
                }
                let stream = network
                    .probe_transport_for(local.clone())
                    .dial(&key("to")?)
                    .await
                    .map_err(display)?;
                let sent = stream.send(bytes).await.map_err(display);
                stream.close();
                sent?;
            }
        }
        Ok(())
    }

    pub(super) fn view(&self, findings: &[PeerFinding]) -> Value {
        let dropped: Map<String, Value> = findings
            .iter()
            .filter(|finding| finding.code == "reachability_dropped")
            .filter_map(|finding| serde_json::from_str::<Value>(&finding.detail).ok())
            .filter_map(|detail| detail["counts"].as_object().cloned())
            .flatten()
            .filter(|(label, _)| label.starts_with("app_data") || label == "frame_oversize")
            .collect();
        json!({ "received": self.frames.lock().unwrap().clone(), "dropped": dropped })
    }
}
