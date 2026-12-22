mod faults;

use std::sync::Arc;

use async_trait::async_trait;
use serde_json::Value;

use crate::{
    friend::FriendStatus as EdgeStatus,
    identity::{PeerKey, Signature},
    peer::{PeerCore, PeerError, PeerOptions, PeerSigner, PEER_CORE_APP},
    record::{Envelope, Enveloped},
    social::{
        AppGrantBody, DeltaOperation, FriendRequestStatus, MemorySocialStore, RequestId, Scope,
        ScopedVerb, SenderProfile, SocialDelta, SocialRecord, SocialStore, Verb,
    },
};

use super::{
    cast_by_key, cast_key, cast_member, cast_signer, CastName, Fields, FriendStatus, FriendView,
    IncomingRequest, LoopbackNetwork, ManualClock, OutgoingRequest, Scenario, ScenarioEnv,
    ScenarioPeer, ScenarioView, SeqIds,
};

pub struct CoreScenarioPeer {
    name: CastName,
    core: PeerCore,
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
        let store = MemorySocialStore::new(member.key.clone()).map_err(display)?;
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
        let core = PeerCore::open(PeerOptions::new(
            SenderProfile {
                name: member.display_name.to_owned(),
                bio: Some(member.bio.to_owned()),
                avatar: None,
                accent: None,
            },
            Arc::new(store),
            Arc::new(faults::Outgoing {
                transport: network.transport_for(member.key.clone()),
                sends: setup.and_then(|setup| setup.sends),
            }),
            Arc::new(CastSigner(name)),
            Arc::new(clock.clone()),
            Arc::new(SeqIds::new(name.as_str())),
        ))
        .map_err(display)?;
        peers.push(CoreScenarioPeer { name, core });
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

#[async_trait]
impl ScenarioPeer for CoreScenarioPeer {
    fn name(&self) -> CastName {
        self.name
    }

    async fn run(&self, command: &str, args: &Fields) -> Result<(), String> {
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
            "addFriend" => self
                .core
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
                let snapshot = self.core.snapshot().await.map_err(display)?.social;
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
                    self.core.accept_request(&from, &id).await.map_err(display)
                } else {
                    self.core.decline_request(&from, &id).await.map_err(display)
                }
            }
            "block" => self.core.block(&key("peer")?).await.map_err(display),
            "unblock" => self.core.unblock(&key("peer")?).await.map_err(display),
            _ => Err(format!("command not implemented: {command}")),
        }
    }

    async fn view(&self) -> Result<ScenarioView, String> {
        let snapshot = self.core.snapshot().await.map_err(display)?;
        let mut view = ScenarioView::new("friends");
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
            view.friends.push(FriendView::new(name_of(&key)?, status));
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
        Err("restart is not implemented".to_owned())
    }

    async fn idle(&self) -> Result<(), String> {
        self.core.idle().await.map_err(display)
    }
}
