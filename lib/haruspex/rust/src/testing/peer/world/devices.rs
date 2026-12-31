use std::{collections::BTreeMap, sync::Arc};

use serde_json::{json, Value};

use crate::{
    devices::{
        create_add_key, create_genesis, create_remove_key, derive_device_set, device_op_id,
        DeviceLimits, DeviceOp, DeviceOpKind, DeviceOpStatement, DeviceOpStore, DeviceStatus,
        MemoryDeviceOpStore, NewDevice,
    },
    peer::{
        sign_fixture_message_for, PeerCore, PeerDeviceOptions, PeerError, PeerSyncOptions,
        Transport,
    },
    protocol::CoreMessage,
    social::UnixMillis,
};

use super::{display, name_of, CastSigner, CoreScenarioPeer};
use crate::testing::peer::{cast_key, cast_signer, CastName, Fields, Scenario, ScenarioView};

#[derive(Default)]
pub(super) struct DeviceWorld {
    pub(super) stores: BTreeMap<CastName, Arc<MemoryDeviceOpStore>>,
    initial: BTreeMap<CastName, Vec<DeviceOp>>,
    options: BTreeMap<CastName, PeerDeviceOptions>,
}

impl DeviceWorld {
    pub(super) async fn build(scenario: &Scenario, now: UnixMillis) -> Result<Self, String> {
        let Some(setup) = &scenario.peers else {
            return Ok(Self::default());
        };
        if !setup
            .values()
            .any(|peer| peer.identity.is_some() || peer.knows.is_some() || peer.sync.is_some())
        {
            return Ok(Self::default());
        }
        let mut world = Self::default();
        if setup.values().any(|peer| peer.sync.is_some()) {
            for (&name, setup) in setup {
                let Some(sync) = setup.sync.as_ref() else {
                    continue;
                };
                let signer = cast_signer(sync.identity);
                let genesis = create_genesis(signer).map_err(display)?;
                let mut history = vec![genesis.clone()];
                for &member in sync.members.as_deref().unwrap_or_default() {
                    if member != sync.identity {
                        history.push(
                            create_add_key(
                                signer.key(),
                                signer,
                                NewDevice::Signer(cast_signer(member)),
                                vec![genesis.id.clone()],
                                now,
                            )
                            .map_err(display)?,
                        );
                    }
                }
                let store = Arc::new(MemoryDeviceOpStore::default());
                store.put(signer.key(), &history).await.map_err(display)?;
                let mut options = PeerDeviceOptions::new(signer.key().clone(), store.clone());
                let siblings = sync
                    .siblings
                    .iter()
                    .flatten()
                    .map(|name| cast_key(*name).clone())
                    .collect();
                let platform = sync
                    .platform
                    .as_ref()
                    .map(|platform| serde_json::from_value(json!(platform)))
                    .transpose()
                    .map_err(display)?
                    .unwrap_or_default();
                options.sync = Some(PeerSyncOptions::new(siblings, platform));
                world.initial.insert(name, history);
                world.options.insert(name, options);
                world.stores.insert(name, store);
            }
            return Ok(world);
        }
        for &name in &scenario.cast {
            let identity = name.identity();
            let signer = cast_signer(identity);
            if let std::collections::btree_map::Entry::Vacant(entry) = world.initial.entry(identity)
            {
                entry.insert(vec![create_genesis(signer).map_err(display)?]);
            }
            let ops = world.initial.get_mut(&identity).unwrap();
            if name != identity
                && !setup
                    .get(&name)
                    .is_some_and(|peer| peer.linked == Some(false))
            {
                ops.push(
                    create_add_key(
                        signer.key(),
                        signer,
                        NewDevice::Signer(cast_signer(name)),
                        vec![ops.last().unwrap().id.clone()],
                        UnixMillis::new(0)?,
                    )
                    .map_err(display)?,
                );
            }
        }
        for &name in &scenario.cast {
            if !world.initial.contains_key(&name.identity()) {
                continue;
            }
            let store = Arc::new(MemoryDeviceOpStore::default());
            let known = setup
                .get(&name)
                .and_then(|peer| peer.knows.as_deref())
                .unwrap_or_default();
            for identity in std::iter::once(name.identity()).chain(known.iter().copied()) {
                let ops = world
                    .initial
                    .get(&identity)
                    .ok_or("no device history for identity")?;
                store.put(cast_key(identity), ops).await.map_err(display)?;
            }
            let mut options =
                PeerDeviceOptions::new(cast_key(name.identity()).clone(), store.clone());
            if scenario
                .cast
                .iter()
                .any(|other| *other != name && other.identity() == name.identity())
            {
                options.sync = Some(PeerSyncOptions {
                    app: setup
                        .get(&name)
                        .and_then(|peer| peer.app.clone())
                        .map(|app| crate::peer::DeviceApp::new(app, None)),
                    ..Default::default()
                });
            }
            world.options.insert(name, options);
            world.stores.insert(name, store);
        }
        Ok(world)
    }

    pub(super) fn options(&self, name: CastName) -> Option<PeerDeviceOptions> {
        self.options.get(&name).cloned()
    }

    pub(super) fn initial(&self, name: CastName) -> &[DeviceOp] {
        &self.initial[&name]
    }
}

pub(super) fn address(args: &Fields, field: &str) -> Result<CastName, String> {
    args.get(field)
        .and_then(Value::as_str)
        .and_then(|text| {
            CastName::ADDRESSES
                .into_iter()
                .find(|name| name.as_str() == text)
        })
        .ok_or_else(|| format!("expected a cast address for {field}"))
}

impl CoreScenarioPeer {
    pub(super) async fn device_command(
        &self,
        core: &PeerCore,
        command: &str,
        args: &Fields,
    ) -> Result<(), String> {
        let own = self.name.identity();
        let identity = cast_key(own);
        let member = |field| {
            let name = address(args, field)?;
            if name.identity() != own || !self.device_world.stores.contains_key(&name) {
                return Err("expected a declared device of this identity".to_owned());
            }
            Ok(name)
        };
        let store = self
            .device_world
            .stores
            .get(&self.name)
            .ok_or("devices unavailable")?;
        let now = self.options.clock.now();
        let held = store.list(identity).await.map_err(display)?;
        match command {
            "learnDeviceHistory" => {
                let other = self.device_world.stores.get(&member("from")?).unwrap();
                store
                    .put(identity, &other.list(identity).await.map_err(display)?)
                    .await
                    .map_err(display)
            }
            "deviceHeartbeat" | "deviceStatement" | "deviceOps" => {
                self.device_probe(command, args, held).await
            }
            "retirementNotice" => {
                let signer = cast_signer(self.name);
                let set = derive_device_set(identity, &held).map_err(display)?;
                let statement = DeviceOpStatement::key_change(
                    identity,
                    signer.key(),
                    identity,
                    set.heads,
                    now,
                    DeviceOpKind::IdentityRetired,
                );
                let bytes = statement.bytes_for_signing().map_err(display)?;
                let mut history = held;
                let signature = if args.get("forged") == Some(&Value::Bool(true)) {
                    cast_signer(CastName::Sluggo).sign(&bytes)
                } else {
                    signer.sign(&bytes)
                };
                history.push(DeviceOp {
                    id: device_op_id(&bytes),
                    statement,
                    signature,
                    accepted: None,
                });
                self.device_probe("deviceOps", args, history).await
            }
            "eraseDevice" | "destroyIdentity" | "wipeLocal" => {
                let progress = std::sync::atomic::AtomicUsize::new(0);
                let count = |_: &crate::peer::EraseNotice| {
                    progress.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                };
                let result = match command {
                    "destroyIdentity" => core.destroy_identity(Some(&count)).await,
                    "wipeLocal" => core.wipe_local().await,
                    _ => core.erase_device(Some(&count)).await,
                };
                let actual = match result {
                    Ok(report) => {
                        let mut notified = serde_json::Map::new();
                        for notice in &report.notified {
                            notified
                                .insert(name_of(&notice.peer)?, json!([notice.to, notice.outcome]));
                        }
                        let mut backup = serde_json::Map::new();
                        for retract in &report.backup {
                            backup.insert(name_of(&retract.hub)?, json!(retract.outcome));
                        }
                        json!({ "report": {
                            "notified": notified, "backup": backup,
                            "progress": progress.into_inner(), "wiped": report.wiped,
                        } })
                    }
                    Err(PeerError::DeviceChange(reason)) => json!({ "refused": reason }),
                    Err(error) => return Err(display(error)),
                };
                let wipes = self
                    .options
                    .wipes
                    .0
                    .load(std::sync::atomic::Ordering::SeqCst);
                let expected = Value::Object(args.clone());
                if actual == expected && wipes == usize::from(actual.get("report").is_some()) {
                    Ok(())
                } else {
                    Err(format!(
                        "expected {expected}, got {actual} after {wipes} wipes"
                    ))
                }
            }
            "restoreDevice" | "removeDevice" if args.get("stale") != Some(&Value::Bool(true)) => {
                let device = cast_key(member("device")?);
                let actual = match if command == "removeDevice" {
                    core.remove_device(device).await
                } else {
                    core.restore_device(device).await
                } {
                    Ok(()) => Value::Null,
                    Err(PeerError::DeviceChange(reason)) => json!(reason),
                    Err(error) => return Err(display(error)),
                };
                let expected = args.get("refused").unwrap_or(&Value::Null);
                if &actual == expected {
                    Ok(())
                } else {
                    Err(format!("expected {expected}, got {actual}"))
                }
            }
            "linkDevice" | "removeDevice" | "recordStaleRemovals" => {
                let target = member("device")?;
                let initial = self.device_world.initial.get(&own).unwrap();
                let stale = args.get("stale") == Some(&Value::Bool(true))
                    || command == "recordStaleRemovals";
                let set = derive_device_set(identity, if stale { initial } else { &held })
                    .map_err(display)?;
                let signer = cast_signer(self.name);
                if command == "recordStaleRemovals" {
                    let count = args
                        .get("count")
                        .and_then(Value::as_i64)
                        .filter(|value| (1..=65).contains(value))
                        .ok_or("expected one to 65 stale operations")?;
                    let at = self.device_world.stores.get(&member("at")?).unwrap();
                    let mut ops = Vec::new();
                    for i in 1..=count {
                        ops.push(
                            create_remove_key(
                                identity,
                                signer,
                                cast_key(target),
                                set.heads.clone(),
                                UnixMillis::new(now.get() + i)?,
                            )
                            .map_err(display)?,
                        );
                    }
                    let admitted = at
                        .add(identity, &ops, &DeviceLimits::default())
                        .await
                        .map_err(display)?;
                    if !admitted.invalid.is_empty()
                        || args.get("refused") != Some(&json!(admitted.refused.len()))
                    {
                        return Err(format!(
                            "unexpected quota result: {} refused",
                            admitted.refused.len()
                        ));
                    }
                    return Ok(());
                }
                let op = if command == "linkDevice" {
                    create_add_key(
                        identity,
                        signer,
                        NewDevice::Signer(cast_signer(target)),
                        set.heads,
                        now,
                    )
                } else {
                    create_remove_key(identity, signer, cast_key(target), set.heads, now)
                }
                .map_err(display)?;
                let mut next = held;
                next.push(op);
                let op = next.last().unwrap();
                if derive_device_set(identity, &next)
                    .map_err(display)?
                    .rejected
                    .iter()
                    .any(|entry| entry.id == op.id)
                {
                    return Err("device operation was rejected".to_owned());
                }
                store
                    .put(identity, std::slice::from_ref(op))
                    .await
                    .map_err(display)?;
                if command == "linkDevice" {
                    self.device_world.stores[&target]
                        .put(identity, &next)
                        .await
                        .map_err(display)?;
                }
                Ok(())
            }
            _ => Err(format!("command not implemented: {command}")),
        }
    }

    async fn device_probe(
        &self,
        command: &str,
        args: &Fields,
        mut held: Vec<DeviceOp>,
    ) -> Result<(), String> {
        let target = address(args, "to")?;
        let author = if args.contains_key("as") {
            address(args, "as")?
        } else {
            self.name
        };
        let author = cast_key(author.identity());
        let signer = CastSigner(self.name);
        match args.get("authority").and_then(Value::as_str) {
            Some("none") => held.clear(),
            Some("genesis") => held.retain(|op| op.statement.kind == DeviceOpKind::Genesis),
            _ => {}
        }
        let name = crate::testing::peer::cast_member(self.name).display_name;
        let frame = match command {
            "deviceOps" => {
                json!({"type": "haruspex:device-ops", "v": 1, "identity": author, "ops": held })
            }
            "deviceHeartbeat" => {
                json!({"type": "heartbeat", "v": 1, "nodeId": author, "username": name })
            }
            _ => {
                let id = args.get("id").and_then(Value::as_str).map_or_else(
                    || format!("{}:device-probe", self.name.as_str()),
                    str::to_owned,
                );
                let mut message: CoreMessage = serde_json::from_value(json!({
                    "type": "friend-request", "v": 1, "fromNodeId": author, "fromUsername": name, "requestId": id
                })).map_err(display)?;
                sign_fixture_message_for(
                    &signer,
                    author,
                    cast_key(target.identity()),
                    &mut message,
                    self.options.clock.now(),
                )
                .map_err(display)?;
                let mut frame = serde_json::to_value(message).map_err(display)?;
                if !held.is_empty() {
                    frame["authority"] = json!(held);
                }
                frame
            }
        };
        let dialed = self
            .network
            .probe_transport_for(cast_key(self.name).clone())
            .dial(cast_key(target))
            .await;
        let stream = match (dialed, args.get("unreachable").and_then(Value::as_bool)) {
            (Err(error), Some(true)) if error.kind == crate::peer::DialErrorKind::Unreachable => {
                return Ok(())
            }
            (Err(error), _) => return Err(display(error)),
            (Ok(stream), Some(true)) => {
                stream.close();
                return Err("expected the device to be unreachable".into());
            }
            (Ok(stream), _) => stream,
        };
        let sent = stream
            .send(serde_json::to_vec(&frame).map_err(display)?)
            .await;
        stream.close();
        sent.map_err(display)
    }

    pub(super) async fn device_view(&self, view: &mut ScenarioView) -> Result<(), String> {
        let Some(store) = self.device_world.stores.get(&self.name) else {
            return Ok(());
        };
        let mut sets = BTreeMap::new();
        for identity in store.identities().await.map_err(display)? {
            let ops = store.list(&identity).await.map_err(display)?;
            let set = derive_device_set(&identity, &ops).map_err(display)?;
            let keys = |status| {
                set.devices
                    .iter()
                    .filter(|entry| entry.status == status)
                    .map(|entry| name_of(&entry.key))
                    .collect::<Result<Vec<_>, _>>()
            };
            let active = keys(DeviceStatus::Active)?;
            sets.insert(
                name_of(&identity)?,
                json!({
                    "active": active, "suspended": keys(DeviceStatus::Suspended)?,
                    "removed": keys(DeviceStatus::Removed)?, "storedOps": ops.len(),
                    "retired": set.retired,
                }),
            );
        }
        view.stored_authority = Some(sets.keys().cloned().collect());
        view.device_sets = Some(sets);
        view.wipes = Some(
            self.options
                .wipes
                .0
                .load(std::sync::atomic::Ordering::SeqCst),
        );
        let mut held_for = Vec::new();
        for &held in self.device_world.stores.keys() {
            if !self
                .options
                .relay
                .store
                .for_target(&crate::relay::RelayTarget::Peer(cast_key(held).clone()), 1)
                .await
                .map_err(display)?
                .is_empty()
            {
                held_for.push(held.as_str());
            }
        }
        view.relay_held_for = Some(held_for);
        Ok(())
    }
}
