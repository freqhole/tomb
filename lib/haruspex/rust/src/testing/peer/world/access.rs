use serde_json::{json, Value};

use crate::{
    identity::PeerKey,
    inbox::read_model::InboxCounts,
    knock::KnockStatus,
    peer::{AppExtensions, ConsentAccess, KnockAnswerOptions, PeerCore, PeerError},
    protocol::kinds::knock::WireKnockScope,
    record::ExtRegistry,
};

use super::{display, match_refusal, CoreScenarioPeer, Fields};

pub(super) struct FixtureExtensions {
    registry: ExtRegistry,
    value: std::sync::Mutex<Value>,
}

impl Default for FixtureExtensions {
    fn default() -> Self {
        Self {
            registry: ExtRegistry::new(),
            value: std::sync::Mutex::new(json!("fixture")),
        }
    }
}

#[async_trait::async_trait]
impl AppExtensions for FixtureExtensions {
    fn registry(&self) -> &ExtRegistry {
        &self.registry
    }

    async fn read(&self, namespace: &str) -> Result<Value, PeerError> {
        if namespace != "hello_music" {
            return Err(PeerError::Invalid("unknown fixture namespace"));
        }
        Ok(self.value.lock().unwrap().clone())
    }

    async fn write(&self, namespace: &str, value: Value) -> Result<(), PeerError> {
        if namespace != "hello_music" {
            return Err(PeerError::Invalid("unknown fixture namespace"));
        }
        *self.value.lock().unwrap() = value;
        Ok(())
    }
}

pub(super) fn is_command(command: &str) -> bool {
    matches!(
        command,
        "knock"
            | "probeKnock"
            | "answerKnock"
            | "requestConsent"
            | "answerConsent"
            | "revokeConsent"
            | "readDataset"
            | "readExt"
            | "writeExt"
    )
}

impl CoreScenarioPeer {
    pub(super) async fn access_command(
        &self,
        core: &PeerCore,
        command: &str,
        args: &Fields,
        key: impl Fn(&str) -> Result<PeerKey, String>,
    ) -> Result<(), String> {
        let input = |name: &str| args.get(name).cloned().unwrap_or(Value::Null);
        let string = |name: &str| {
            args.get(name)
                .and_then(Value::as_str)
                .ok_or_else(|| format!("missing {name}"))
        };
        match command {
            "knock" => {
                let scope: WireKnockScope =
                    serde_json::from_value(input("scope")).map_err(display)?;
                core.access()
                    .knock(
                        &key("to")?,
                        scope.to_store(),
                        args.get("message")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned(),
                    )
                    .await
                    .map_err(display)?;
            }
            "probeKnock" => {
                let mut args = args.clone();
                args.insert("message".to_owned(), json!("knock"));
                let result = super::probe::send(
                    &self.network,
                    self.options.signer.key(),
                    &key("to")?,
                    &args,
                )
                .await?;
                *self.probe.lock().await = Some(result);
            }
            "answerKnock" => {
                let id = core
                    .snapshot()
                    .await
                    .map_err(display)?
                    .knocks_in
                    .iter()
                    .find(|row| row.status == KnockStatus::Pending)
                    .ok_or("no pending knock")?
                    .id;
                let decision = serde_json::from_value(input("decision")).map_err(display)?;
                let result = core
                    .access()
                    .respond_to_knock(id, decision, KnockAnswerOptions::default())
                    .await;
                if let Some(refused) = args.get("refused") {
                    let actual = match result {
                        Ok(()) => json!({"ok": true}),
                        Err(error) => {
                            let mut error = json!(error);
                            error["ok"] = json!(false);
                            error
                        }
                    };
                    return match_refusal(refused, &actual);
                }
                result.map_err(display)?;
            }
            "requestConsent" => {
                core.consent()
                    .request(
                        string("app")?.to_owned(),
                        serde_json::from_value(input("scopes")).map_err(display)?,
                        "fixture".to_owned(),
                    )
                    .await
                    .map_err(display)?;
            }
            "answerConsent" => {
                let app = string("app")?;
                let id = core
                    .snapshot()
                    .await
                    .map_err(display)?
                    .consent
                    .into_iter()
                    .find(|row| row.app == app)
                    .ok_or("no pending consent request")?
                    .id;
                let answer = string("decision")?;
                if answer == "decline" {
                    core.consent().decline(&id).await.map_err(display)?;
                } else {
                    let access: ConsentAccess =
                        serde_json::from_value(input("decision")).map_err(display)?;
                    let expires_at = args
                        .get("ttlMs")
                        .and_then(Value::as_i64)
                        .and_then(|ttl| self.options.clock.now().get().checked_add(ttl));
                    core.consent()
                        .grant(&id, access, expires_at)
                        .await
                        .map_err(display)?;
                }
            }
            "revokeConsent" => core
                .consent()
                .revoke(string("app")?)
                .await
                .map_err(display)?,
            _ => {
                let scoped = core.for_app(string("app")?);
                let result = match command {
                    "readDataset" => scoped.read_dataset(string("name")?).await,
                    "readExt" => scoped.read_ext(string("namespace")?).await,
                    "writeExt" => scoped
                        .write_ext(string("namespace")?, input("value"))
                        .await
                        .map(|()| Value::Null),
                    _ => return Err("unknown access command".to_owned()),
                };
                let decision = match &result {
                    Ok(_) => json!("allow"),
                    Err(error) => {
                        let failure = json!(error);
                        failure
                            .get("decision")
                            .unwrap_or(&failure["reason"])
                            .clone()
                    }
                };
                if decision != input("decision") {
                    return Err(format!(
                        "expected decision {}, got {decision}",
                        input("decision")
                    ));
                }
                if command == "readExt"
                    && args
                        .get("value")
                        .is_some_and(|expected| result.as_ref().ok() != Some(expected))
                {
                    return Err(format!(
                        "expected extension value {}, got {result:?}",
                        input("value")
                    ));
                }
            }
        }
        Ok(())
    }
}

pub(super) fn view(snapshot: &crate::peer::PeerSnapshot, now: i64) -> Value {
    let InboxCounts { by_kind, .. } = &snapshot.inbox;
    let count = |kind| by_kind.get(kind).map_or(0, |count| count.unread);
    let mut granted: Vec<_> = snapshot
        .social
        .app_grants
        .iter()
        .filter(|row| {
            row.body.app != crate::peer::PEER_CORE_APP
                && !row.envelope.is_deleted()
                && row.body.expires_at.is_none_or(|end| end > now)
        })
        .map(|row| &row.body.app)
        .collect();
    granted.sort_unstable();
    granted.dedup();
    json!({
        "pendingApps": snapshot.consent.iter().map(|row| &row.app).collect::<Vec<_>>(),
        "grantedApps": granted,
        "knocksIn": snapshot.knocks_in.iter().map(|row| row.status).collect::<Vec<_>>(),
        "knocksOut": snapshot.knocks_out.iter().map(|row| row.status).collect::<Vec<_>>(),
        "inboxKnocks": count("knock"),
        "inboxOutcomes": count("knock-outcome"),
    })
}
