use std::time::Duration;

use serde_json::{json, Value};

use crate::{
    devices::link::{encode_offer, link_code, ExistingDevicePhase, NewDevicePhase},
    peer::{LinkHost, LinkHostOptions, LinkOfferOptions, PeerCore},
    social::{DeltaOperation, SocialDelta, SocialRecord},
    testing::peer::{cast_key, Fields, ScenarioView},
};

use super::{devices::address, display, CoreScenarioPeer};

const WAIT: Duration = Duration::from_secs(2);

impl CoreScenarioPeer {
    pub(super) async fn finish_link_probe(&self, args: &Fields) -> Result<(), String> {
        let host = self
            .link_world
            .get(&address(args, "to")?)
            .ok_or("no link host")?;
        let link = host
            .lock()
            .await
            .as_ref()
            .and_then(LinkHost::current)
            .ok_or("no offer")?;
        // the probe closed its side of the stream; wait for the hosted ceremony to observe that.
        tokio::time::timeout(
            WAIT,
            link.subscribe()
                .wait_for(|state| state.phase == NewDevicePhase::Failed),
        )
        .await
        .map_err(display)?
        .map_err(display)?;
        Ok(())
    }

    pub(super) async fn link_command(
        &self,
        core: &mut Option<PeerCore>,
        command: &str,
        args: &Fields,
    ) -> Result<(), String> {
        let links = &self.link_world;
        match command {
            "openLinkOffer" => {
                let mut host = links.get(&self.name).ok_or("no link host")?.lock().await;
                if host.is_none() {
                    let options = &self.options;
                    let devices = options.devices.as_ref().ok_or("devices unavailable")?;
                    let mut link = LinkHostOptions::new(
                        options.transport.clone(),
                        options.signer.clone(),
                        options.clock.clone(),
                        devices.ops.clone(),
                    );
                    link.limits = devices.limits;
                    drop(core.take());
                    *host = Some(LinkHost::open(link).map_err(display)?);
                }
                let mut options = LinkOfferOptions::default();
                if let Some(ttl) = args.get("ttlMs") {
                    options.ttl_ms = ttl.as_i64().ok_or("invalid link offer TTL")?;
                }
                host.as_ref()
                    .unwrap()
                    .open_offer(options)
                    .map_err(display)?;
                Ok(())
            }
            "linkFromOffer" => {
                let core = core.as_ref().ok_or("peer is closed")?;
                let new = links
                    .get(&address(args, "from")?)
                    .ok_or("no link host")?
                    .lock()
                    .await
                    .as_ref()
                    .and_then(LinkHost::current)
                    .ok_or("no offer")?;
                let text =
                    encode_offer(&new.state().offer).map_err(|error| format!("{error:?}"))?;
                match core.link_new_device(&text, None) {
                    Err(reason) if args.get("refused") == Some(&json!(reason)) => Ok(()),
                    Err(reason) => Err(display(reason)),
                    Ok(_) if args.contains_key("refused") => {
                        Err("expected link refusal".to_owned())
                    }
                    Ok(link) => tokio::time::timeout(WAIT, async {
                        link.subscribe()
                            .wait_for(|state| {
                                matches!(
                                    state.phase,
                                    ExistingDevicePhase::ComparingCode
                                        | ExistingDevicePhase::Failed
                                )
                            })
                            .await
                            .map_err(display)?;
                        new.subscribe()
                            .wait_for(|state| state.phase == NewDevicePhase::ComparingCode)
                            .await
                            .map_err(display)?;
                        Ok(())
                    })
                    .await
                    .map_err(display)?,
                }
            }
            "confirmLink" => {
                if let Some(link) = core.as_ref().and_then(PeerCore::device_link) {
                    return link
                        .confirm(true)
                        .then_some(())
                        .ok_or("link already closed".to_owned());
                }
                let mut host = links.get(&self.name).ok_or("no link host")?.lock().await;
                let host = host.as_mut().ok_or("no link host")?;
                let link = host.current().ok_or("link has not started")?;
                if !link.confirm(true) {
                    return Err("link already closed".to_owned());
                }
                let linked = tokio::time::timeout(WAIT, link.wait_for_result())
                    .await
                    .map_err(display)?
                    .map_err(display)?;
                let mut known = Vec::new();
                let operations = linked
                    .bundle
                    .friend_edges
                    .iter()
                    .filter_map(|edge| serde_json::from_value(Value::Object(edge.clone())).ok())
                    .filter_map(|edge: crate::friend::FriendEdge| {
                        let peer = edge.peer_key.as_ref()?;
                        if peer == &linked.devices.identity {
                            return None;
                        }
                        known.push(peer.clone());
                        Some(DeltaOperation::Upsert {
                            record: SocialRecord::FriendEdge(edge),
                        })
                    })
                    .collect();
                let options = &self.options;
                let mut tx = options.store.begin().await.map_err(display)?;
                tx.apply(SocialDelta {
                    operations,
                    ..SocialDelta::default()
                })
                .await
                .map_err(display)?;
                tx.commit().await.map_err(display)?;
                let peer = PeerCore::open_from_link(
                    host,
                    options.identity.clone(),
                    options.store.clone(),
                    options.ids.clone(),
                    |peer| {
                        options.configure(peer);
                        peer.devices.as_mut().unwrap().sync = options
                            .devices
                            .as_ref()
                            .and_then(|devices| devices.sync.clone());
                    },
                )
                .await
                .map_err(display)?;
                for key in known {
                    peer.remember_scenario_peer(&key).await.map_err(display)?;
                }
                *core = Some(peer);
                Ok(())
            }
            _ => Err("unknown link command".to_owned()),
        }
    }

    pub(super) async fn link_view(&self, core: Option<&PeerCore>, view: &mut ScenarioView) {
        if let Some(link) = core.and_then(PeerCore::device_link) {
            let mut rx = link.subscribe();
            if rx.borrow().local == Some(true) {
                let _ = tokio::time::timeout(
                    WAIT,
                    rx.wait_for(|state| {
                        matches!(
                            state.phase,
                            ExistingDevicePhase::Done | ExistingDevicePhase::Failed
                        )
                    }),
                )
                .await;
            }
            let state = link.state();
            let mut value = serde_json::to_value(&state).unwrap();
            if state.phase == ExistingDevicePhase::ComparingCode {
                value["words"] = json!(link_code(
                    &state.offer.nonce,
                    cast_key(self.name),
                    &state.offer.key
                ));
            }
            view.link = Some(value);
        } else if let Some(host) = self.link_world.get(&self.name) {
            if let Some(host) = host.lock().await.as_ref() {
                view.findings
                    .extend(host.finding().map(|finding| finding.code.to_owned()));
                if let Some(link) = host.current() {
                    let mut value = serde_json::to_value(link.state()).unwrap();
                    if let Some(words) = link.words() {
                        value["words"] = json!(words);
                    }
                    view.link = Some(value);
                }
            }
        }
    }
}
