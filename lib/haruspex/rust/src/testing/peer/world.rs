mod faults;
mod probe;

use std::{collections::BTreeMap, sync::Arc};

use async_trait::async_trait;
use serde_json::Value;
use tokio::sync::Mutex;

use crate::{
    friend::FriendStatus as EdgeStatus,
    identity::{PeerKey, Signature},
    peer::{
        Clock, IdSource, PeerCore, PeerError, PeerOptions, PeerRelayOptions, PeerSigner, Transport,
        PEER_CORE_APP,
    },
    record::{Envelope, Enveloped},
    relay::{MemoryRelayStore, RelayHoldFor, RelayPolicy},
    social::{
        parse_presence_audience, AppGrantBody, DeltaOperation, FriendRequestStatus,
        MemorySocialStore, PresenceAudience, Reachability, RequestId, Scope, ScopedVerb,
        SenderProfile, SocialDelta, SocialRecord, SocialStore, Verb,
    },
};

use super::{
    cast_by_key, cast_key, cast_member, cast_signer, CastName, Fields, FriendPresence,
    FriendStatus, FriendView, IncomingRequest, LoopbackNetwork, ManualClock, OutgoingRequest,
    ProbeView, Scenario, ScenarioEnv, ScenarioPeer, ScenarioReachability, ScenarioView, SeqIds,
};

pub struct CoreScenarioPeer {
    name: CastName,
    core: Mutex<Option<PeerCore>>,
    options: CoreOptions,
    network: LoopbackNetwork,
    probe: Mutex<Option<ProbeView>>,
}

struct CoreOptions {
    identity: SenderProfile,
    store: Arc<dyn SocialStore>,
    transport: Arc<dyn Transport>,
    signer: Arc<dyn PeerSigner>,
    clock: Arc<dyn Clock>,
    ids: Arc<dyn IdSource>,
    reachability: Reachability,
    relay: PeerRelayOptions,
}

impl CoreOptions {
    fn open(&self) -> Result<PeerCore, PeerError> {
        let mut options = PeerOptions::new(
            self.identity.clone(),
            self.store.clone(),
            self.transport.clone(),
            self.signer.clone(),
            self.clock.clone(),
            self.ids.clone(),
        );
        options.reachability = self.reachability;
        options.relay = Some(self.relay.clone());
        PeerCore::open(options)
    }
}

struct CastSigner(CastName);

impl PeerSigner for CastSigner {
    fn key(&self) -> &PeerKey {
        cast_key(self.0)
    }

    fn sign(&self, statement: &[u8]) -> Result<Signature, PeerError> {
        Ok(cast_signer(self.0).sign(statement))
    }
}

pub async fn build_peer_world(
    scenario: &Scenario,
) -> Result<ScenarioEnv<CoreScenarioPeer>, String> {
    let clock = ManualClock::default();
    let network = LoopbackNetwork::default();
    let mut peers = Vec::new();
    for &name in &scenario.cast {
        let member = cast_member(name);
        let setup = scenario.peers.as_ref().and_then(|peers| peers.get(&name));
        let store = Arc::new(MemorySocialStore::new(member.key.clone()).map_err(display)?);
        let relay_store = faults::relay_store(
            Arc::new(MemoryRelayStore::default()),
            setup.and_then(|setup| setup.alters),
        );
        let mut relay_policy = RelayPolicy::default();
        if setup.is_some_and(|setup| matches!(setup.holds, Some(super::Holds::Nobody))) {
            relay_policy.hold_for = RelayHoldFor::Nobody;
        }
        let grant = Enveloped::new(
            Envelope::new("peer-core-friends-grant", 1).map_err(display)?,
            AppGrantBody::new(
                PEER_CORE_APP,
                [Verb::Read, Verb::Write]
                    .into_iter()
                    .map(|verb| {
                        ScopedVerb::new(
                            Scope::Dataset {
                                name: "friends".to_owned(),
                            },
                            verb,
                        )
                    })
                    .collect(),
                1,
                None,
            ),
        )?;
        let mut tx = store.begin().await.map_err(display)?;
        tx.apply(SocialDelta {
            operations: vec![DeltaOperation::Upsert {
                record: SocialRecord::AppGrant(grant),
            }],
            ..SocialDelta::default()
        })
        .await
        .map_err(display)?;
        tx.commit().await.map_err(display)?;
        let options = CoreOptions {
            identity: SenderProfile {
                name: member.display_name.to_owned(),
                bio: Some(member.bio.to_owned()),
                avatar: None,
                accent: None,
            },
            store,
            transport: Arc::new(faults::Outgoing {
                transport: network.transport_for(member.key.clone()),
                sends: setup.and_then(|setup| setup.sends),
                alters: setup.and_then(|setup| setup.alters),
            }),
            signer: Arc::new(CastSigner(name)),
            clock: Arc::new(clock.clone()),
            ids: Arc::new(SeqIds::new(name.as_str())),
            reachability: match setup.and_then(|setup| setup.reachability) {
                None | Some(ScenarioReachability::Open) => Reachability::Open,
                Some(ScenarioReachability::Friends | ScenarioReachability::Default) => {
                    Reachability::Friends
                }
                Some(ScenarioReachability::Nobody) => Reachability::Nobody,
            },
            relay: PeerRelayOptions {
                store: relay_store,
                policy: relay_policy,
                relays: setup
                    .and_then(|setup| setup.relays.as_ref())
                    .into_iter()
                    .flatten()
                    .map(|relay| cast_key(*relay).clone())
                    .collect(),
            },
        };
        let core = options.open().map_err(display)?;
        peers.push(CoreScenarioPeer {
            name,
            core: Mutex::new(Some(core)),
            options,
            network: network.clone(),
            probe: Mutex::new(None),
        });
    }
    Ok(ScenarioEnv::new(peers, clock, network))
}

fn display(error: impl ToString) -> String {
    error.to_string()
}

fn name_of(peer: &PeerKey) -> Result<String, String> {
    match cast_by_key(peer) {
        Some(member) => Ok(member.name.as_str().to_owned()),
        None => peer.canonical_text().map_err(display),
    }
}

impl CoreScenarioPeer {
    /// answers a bridge request envelope against this peer's open core.
    pub async fn bridge(&self, request: Value) -> Result<Value, String> {
        let core = self.core.lock().await;
        let core = core.as_ref().ok_or("peer is closed")?;
        Ok(crate::peer::bridge_handle(core, request).await)
    }
}

#[async_trait]
impl ScenarioPeer for CoreScenarioPeer {
    fn name(&self) -> CastName {
        self.name
    }

    async fn run(&self, command: &str, args: &Fields) -> Result<(), String> {
        let core = self.core.lock().await;
        let core = core.as_ref().ok_or("peer is closed")?;
        let key = |field| {
            let text = args
                .get(field)
                .and_then(Value::as_str)
                .ok_or_else(|| format!("unknown peer for {field}"))?;
            match CastName::ALL.into_iter().find(|name| name.as_str() == text) {
                Some(name) => Ok(cast_key(name).clone()),
                None => PeerKey::parse(text).map_err(display),
            }
        };
        match command {
            "probe" => {
                let result =
                    probe::send(&self.network, self.options.signer.key(), &key("to")?, args)
                        .await?;
                *self.probe.lock().await = Some(result);
                Ok(())
            }
            "addFriend" => core
                .add_friend(
                    key("to")?,
                    args.get("introduction")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                )
                .await
                .map_err(display),
            "acceptRequest" | "declineRequest" => {
                let from = key("from")?;
                let snapshot = core.snapshot().await.map_err(display)?.social;
                let pending = snapshot
                    .pending_requests
                    .iter()
                    .find(|record| {
                        record.body.from.key == from
                            && record.body.status == FriendRequestStatus::Pending
                            && record.envelope.deleted_at.is_none()
                    })
                    .ok_or("no pending request from that peer")?;
                let id = RequestId::new(&pending.envelope.id).map_err(display)?;
                if command == "acceptRequest" {
                    core.accept_request(&from, &id).await.map_err(display)
                } else {
                    core.decline_request(&from, &id).await.map_err(display)
                }
            }
            "block" => core.block(&key("peer")?).await.map_err(display),
            "unblock" => core.unblock(&key("peer")?).await.map_err(display),
            "setAlias" => {
                let peer = key("peer")?;
                let alias = match args.get("alias") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(value)) => Some(value.as_str()),
                    _ => return Err("expected text".to_owned()),
                };
                core.set_alias(&peer, alias).await.map_err(display)
            }
            "addTag" | "removeTag" => {
                let peer = key("peer")?;
                let tag = args
                    .get("tag")
                    .and_then(Value::as_str)
                    .ok_or("expected text")?;
                if command == "addTag" {
                    core.add_tag(&peer, tag).await.map_err(display)
                } else {
                    core.remove_tag(&peer, tag).await.map_err(display)
                }
            }
            "setReachability" => {
                let reachability = serde_json::from_value(
                    args.get("reachability").cloned().unwrap_or(Value::Null),
                )
                .map_err(display)?;
                core.set_reachability(reachability).await.map_err(display)
            }
            "setPresenceAudience" => {
                let audience =
                    parse_presence_audience(args.get("audience").unwrap_or(&Value::Null));
                core.set_presence_audience(audience).await.map_err(display)
            }
            _ => Err(format!("command not implemented: {command}")),
        }
    }

    async fn view(&self) -> Result<ScenarioView, String> {
        let core = self.core.lock().await;
        let core = core.as_ref().ok_or("peer is closed")?;
        let snapshot = core.snapshot().await.map_err(display)?;
        let mut view = ScenarioView::new(match snapshot.audience {
            PresenceAudience::Friends => "friends",
            PresenceAudience::Everyone => "everyone",
            PresenceAudience::Nobody => "nobody",
        });
        view.reachability = Some(
            match snapshot.reachability {
                Reachability::Open => "open",
                Reachability::Friends => "friends",
                Reachability::Nobody => "nobody",
            }
            .to_owned(),
        );
        let mut dials = BTreeMap::new();
        for (peer, count) in self.network.dials_from(self.options.signer.key()) {
            dials.insert(name_of(&peer)?, count);
        }
        view.dials = Some(dials);
        view.probe = self.probe.lock().await.clone();
        view.findings = snapshot
            .findings
            .into_iter()
            .map(|finding| finding.code.to_owned())
            .collect();
        for edge in snapshot
            .social
            .edges
            .into_iter()
            .filter(|edge| edge.deleted_at.is_none())
        {
            let Some(key) = edge.peer_key else { continue };
            let status = match edge.status {
                EdgeStatus::Accepted | EdgeStatus::Allowed => FriendStatus::Accepted,
                EdgeStatus::Blocked => FriendStatus::Blocked,
                _ => continue,
            };
            let peer_name = name_of(&key)?;
            let name = edge
                .card
                .as_ref()
                .map_or_else(|| peer_name.clone(), |card| card.name.clone());
            let mut friend = FriendView::new(peer_name, status);
            friend.name = Some(name);
            friend.alias = Some(edge.alias.clone());
            friend.tags = Some(edge.tags.clone());
            if !matches!(status, FriendStatus::Blocked) {
                friend.presence = Some(if snapshot.online.contains(&key) {
                    FriendPresence::Online
                } else if edge.last_seen_at.is_some() {
                    FriendPresence::Offline
                } else {
                    FriendPresence::Unknown
                });
                friend.last_seen = Some(
                    edge.last_seen_at
                        .map(crate::social::UnixMillis::new)
                        .transpose()
                        .map_err(display)?,
                );
            }
            view.friends.push(friend);
        }
        for record in snapshot
            .social
            .pending_requests
            .into_iter()
            .filter(|record| record.envelope.deleted_at.is_none())
        {
            view.requests.incoming.push(IncomingRequest {
                from: name_of(&record.body.from.key)?,
                status: record.body.status.as_str().to_owned(),
                expires_at: record.body.expires_at,
            });
        }
        for record in snapshot
            .social
            .outbound_requests
            .into_iter()
            .filter(|record| record.envelope.deleted_at.is_none())
        {
            view.requests.outgoing.push(OutgoingRequest {
                to: name_of(&record.body.to.key)?,
                status: record.body.status.as_str().to_owned(),
                expires_at: record.body.expires_at,
            });
        }
        view.friends.sort_by(|a, b| a.peer.cmp(&b.peer));
        view.requests.incoming.sort_by(|a, b| a.from.cmp(&b.from));
        view.requests.outgoing.sort_by(|a, b| a.to.cmp(&b.to));
        Ok(view)
    }

    async fn restart(&self) -> Result<(), String> {
        let mut core = self.core.lock().await;
        drop(core.take().ok_or("peer is closed")?);
        *core = Some(self.options.open().map_err(display)?);
        Ok(())
    }

    async fn idle(&self) -> Result<(), String> {
        let core = self.core.lock().await;
        core.as_ref()
            .ok_or("peer is closed")?
            .idle()
            .await
            .map_err(display)
    }
}
