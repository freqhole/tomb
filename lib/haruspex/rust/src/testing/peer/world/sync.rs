use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

use serde_json::{json, Value};

use crate::{
    devices::{
        create_add_key, create_remove_key, derive_device_set, DeviceLimits, DeviceStatus, NewDevice,
    },
    friend::{FriendDirection, FriendEdge, FriendStatus},
    identity::PeerKey,
    peer::{Cancel, Clock, PeerCore, ProfilePatch},
    social::{ContactProfile, DeltaOperation, ProfileField, SocialDelta, SocialRecord, UnixMillis},
    sync::hlc::MAX_CLOCK_SKEW_MS,
    testing::peer::{
        cast_key, cast_signer, CastName, Fields, ManualClock, ScenarioView, SyncSetup,
    },
};

use super::{devices::address, display, name_of, CoreScenarioPeer};

#[derive(Clone, Default)]
pub(super) struct SyncTotals(Arc<Mutex<BTreeMap<String, usize>>>);

impl SyncTotals {
    pub(super) fn count(&self, frame: &Value) {
        if let Some(kind) = frame["type"]
            .as_str()
            .filter(|kind| kind.starts_with("haruspex:sync-"))
        {
            *self.0.lock().unwrap().entry(kind.to_owned()).or_default() += 1;
        }
    }
}

pub(super) struct OffsetClock(pub(super) ManualClock, pub(super) i64);

impl Clock for OffsetClock {
    fn now(&self) -> UnixMillis {
        UnixMillis::new(self.0.now().get() + self.1).expect("scenario clock is bounded")
    }

    fn schedule(&self, at: UnixMillis, run: Box<dyn FnOnce() + Send>) -> Cancel {
        self.0.schedule(
            UnixMillis::new((at.get() - self.1).max(0)).expect("scenario clock is bounded"),
            run,
        )
    }
}

pub(super) fn initial_edges(setup: Option<&SyncSetup>) -> Vec<DeltaOperation> {
    (0..setup.and_then(|setup| setup.edges).unwrap_or_default())
        .map(|index| {
            let mut edge = FriendEdge::new(
                format!("edge-{index}"),
                Some(cast_key(CastName::Fritzi).clone()),
                None,
                FriendStatus::Accepted,
                FriendDirection::Outbound,
                0,
            );
            edge.card = Some(ContactProfile {
                name: "private contact card".to_owned(),
                bio: None,
                avatar: None,
                accent: None,
            });
            edge.last_seen_at = Some(7);
            DeltaOperation::Upsert {
                record: SocialRecord::FriendEdge(edge),
            }
        })
        .collect()
}

impl CoreScenarioPeer {
    pub(super) async fn sync_command(
        &self,
        core: &PeerCore,
        command: &str,
        args: &Fields,
    ) -> Result<(), String> {
        match command {
            "setSyncProfile" => core
                .profile_update(
                    serde_json::from_value::<ProfilePatch>(json!(args)).map_err(display)?,
                )
                .await
                .map_err(display),
            "sync" => {
                let result = core.sync_devices().await;
                if args.get("refused") == Some(&Value::Bool(true)) {
                    if result.is_err() {
                        Ok(())
                    } else {
                        Err("expected device sync refusal".to_owned())
                    }
                } else {
                    result.map_err(display)
                }
            }
            "undoSyncNotice" => {
                let field = args
                    .get("field")
                    .and_then(Value::as_str)
                    .ok_or("expected notice field")?;
                let notice = core
                    .sync_notices()
                    .await
                    .map_err(display)?
                    .into_iter()
                    .find(|notice| notice.field == field)
                    .ok_or("missing notice for field")?;
                core.undo_sync_notice(&notice.id).await.map_err(display)
            }
            "addDevice" | "removeDevice" => {
                let options = self.options.devices.as_ref().ok_or("devices unavailable")?;
                let store = &options.ops;
                let identity = &options.identity;
                let peer = cast_key(address(args, "peer")?);
                let signer = cast_signer(if args.contains_key("by") {
                    address(args, "by")?
                } else {
                    self.name
                });
                let held = store.list(identity).await.map_err(display)?;
                let stale = args.get("stale") == Some(&Value::Bool(true));
                let set = derive_device_set(
                    identity,
                    if stale {
                        self.device_world.initial(self.name)
                    } else {
                        &held
                    },
                )
                .map_err(display)?;
                let now = self.options.clock.now();
                let mut op = if command == "addDevice" {
                    create_add_key(
                        identity,
                        signer,
                        NewDevice::Signer(cast_signer(address(args, "peer")?)),
                        set.heads,
                        now,
                        None,
                    )
                } else {
                    create_remove_key(identity, signer, peer, set.heads, now)
                }
                .map_err(display)?;
                if args.get("forged") == Some(&Value::Bool(true)) {
                    op.signature.value = "AAAA".to_owned();
                    let result = store
                        .add(
                            identity,
                            std::slice::from_ref(&op),
                            &DeviceLimits::default(),
                        )
                        .await
                        .map_err(display)?;
                    if result.invalid == [op.id] && result.accepted.is_empty() {
                        Ok(())
                    } else {
                        Err("expected invalid device operation".to_owned())
                    }
                } else {
                    store.put(identity, &[op]).await.map_err(display)
                }
            }
            "syncProbe" => self.sync_probe(args).await,
            _ => Err(format!("command not implemented: {command}")),
        }
    }

    async fn sync_probe(&self, args: &Fields) -> Result<(), String> {
        let to = cast_key(address(args, "peer")?);
        let survey = self.options.transport.dial(to).await.map_err(display)?;
        let result = async {
            let claim = cast_key(if args.contains_key("as") {
                address(args, "as")?
            } else {
                self.name
            });
            let version = args.get("version").and_then(Value::as_u64).unwrap_or(1);
            let hello = json!({
                "type": "hello", "v": 1, "nodeId": claim,
                "capabilities": { "browse": "knock", "features": { "device-sync": version } },
            });
            survey
                .send(serde_json::to_vec(&hello).map_err(display)?)
                .await
                .map_err(display)?;
            let answer = survey.next_frame().await.map_err(display)?;
            match args
                .get("records")
                .filter(|_| args.get("refused") != Some(&Value::Bool(true)))
            {
                Some(records) if answer.is_some() => {
                    let frame =
                        json!({"type": "haruspex:sync-records", "v": 1, "records": records});
                    survey
                        .send(serde_json::to_vec(&frame).map_err(display)?)
                        .await
                        .map_err(display)?;
                    if survey.next_frame().await.map_err(display)?.is_none() {
                        return Err("sync probe was not acknowledged".to_owned());
                    }
                }
                Some(_) => return Err("sync probe was not accepted".to_owned()),
                None if answer.is_some() => return Err("the stranger got a reply".to_owned()),
                None => {}
            }
            Ok(())
        }
        .await;
        survey.close();
        result
    }

    pub(super) async fn sync_view(
        &self,
        core: &PeerCore,
        edges: &[FriendEdge],
        view: &mut ScenarioView,
    ) -> Result<(), String> {
        let Some(options) = self.options.devices.as_ref() else {
            return Ok(());
        };
        let mut state = core.scenario_sync_state().await.map_err(display)?;
        let mut activity = Vec::new();
        for row in state["rows"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|row| row["kind"] == "device_activity")
        {
            activity.push(json!({
                "device": key_label(&row["record"]["id"])?,
                "lastActiveAt": row["record"]["lastActiveAt"],
                "app": row["record"]["app"], "platform": row["record"]["platform"],
            }));
        }
        let notices = core
            .sync_notices()
            .await
            .map_err(display)?
            .into_iter()
            .map(|notice| {
                let mut value = serde_json::to_value(notice).map_err(display)?;
                value["origin"] = json!(key_label(&value["origin"])?);
                Ok(value)
            })
            .collect::<Result<Vec<_>, String>>()?;
        let mut skew = std::mem::take(&mut state["skew"]);
        for row in skew.as_array_mut().expect("skew array") {
            row["peer"] = json!(key_label(&row["peer"])?);
        }
        let stored = options.ops.list(&options.identity).await.map_err(display)?;
        let set = derive_device_set(&options.identity, &stored).map_err(display)?;
        let active = set
            .devices
            .iter()
            .filter(|device| device.status == DeviceStatus::Active)
            .map(|device| name_of(&device.key))
            .collect::<Result<Vec<_>, _>>()?;
        let tombstones = edges
            .iter()
            .filter(|edge| edge.deleted_at.is_some())
            .count();
        let totals = self.sync_totals.as_ref().unwrap().0.lock().unwrap();
        view.sync = Some(json!({
            "profile": view.profile, "notices": notices,
            "skew": skew, "traceSkew": skew, "activeDevices": active, "storedOps": stored.len(),
            "wallBounded": state["wall"].as_u64().unwrap_or_default() <= self.options.clock.now().get() as u64 + MAX_CLOCK_SKEW_MS,
            "edges": edges.len() - tombstones, "tombstones": tombstones,
            "messages": totals.values().sum::<usize>(),
            "summaryPages": totals.get("haruspex:sync-summary").copied().unwrap_or_default(),
            "recordBatches": totals.get("haruspex:sync-records").copied().unwrap_or_default(),
            "activity": activity,
        }));
        Ok(())
    }

    pub(super) async fn hide_avatar(&self) -> Result<(), String> {
        let mut tx = self.options.store.begin().await.map_err(display)?;
        let identity = self
            .options
            .devices
            .as_ref()
            .map_or_else(|| self.options.signer.key(), |devices| &devices.identity);
        let mut policy = tx
            .load(&crate::social::SocialScope {
                local_peer: identity.clone(),
                peers: Vec::new(),
                record_kinds: Vec::new(),
                group_ids: Vec::new(),
            })
            .await
            .map_err(display)?
            .policy;
        policy.envelope.rev += 1;
        for rule in &mut policy.profile.disclosure {
            rule.fields.retain(|field| field != &ProfileField::Avatar);
        }
        tx.apply(SocialDelta {
            operations: vec![DeltaOperation::Upsert {
                record: SocialRecord::SocialPolicy(policy),
            }],
            ..SocialDelta::default()
        })
        .await
        .map_err(display)?;
        tx.commit().await.map_err(display)
    }
}

fn key_label(raw: &Value) -> Result<String, String> {
    name_of(&PeerKey::parse(raw.as_str().ok_or("expected a peer key")?).map_err(display)?)
}
