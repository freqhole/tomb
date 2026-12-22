use std::sync::Arc;

use crate::{
    identity::PeerKey,
    protocol::{CoreMessage, FriendzMessage, RelayMessage},
    social::{
        decision_ids_for, friend_outcome_body, Admission, FriendOutcome, FriendRequestStatus,
        RelayDelivery, RelayEvent, SocialError,
    },
};
use serde_json::Value;

use super::{frame, proof, Context, PeerError};
use crate::peer::Stream;

impl Context {
    pub(super) async fn inbound(self: &Arc<Self>, from: &PeerKey, stream: &dyn Stream) {
        if let Err(error) = self.ensure_hydrated().await {
            self.finding("inbound_error", error);
            stream.close();
            return;
        }
        let mut allow_flush = false;
        let mut relay_agreed = false;
        loop {
            match stream.next_frame().await {
                Ok(Some(frame)) => {
                    let admission = match self.admit(from, &frame).await {
                        Ok(Admission::Drop) => {
                            stream.close();
                            return;
                        }
                        Ok(admission) => admission,
                        Err(error) => {
                            self.finding("inbound_error", error);
                            stream.close();
                            return;
                        }
                    };
                    match self
                        .dispatch(
                            from,
                            stream,
                            &frame,
                            admission == Admission::ProcessSilently,
                            &mut relay_agreed,
                        )
                        .await
                    {
                        Ok(admitted) => allow_flush |= admitted,
                        Err(error) => self.finding("inbound_error", error),
                    }
                }
                Ok(None) => break,
                Err(error) => {
                    self.finding("inbound_error", error);
                    break;
                }
            }
        }
        stream.close();
        if allow_flush {
            let mut state = self.state.lock().await;
            if let Err(error) = self.flush(&mut state, from).await {
                self.finding("inbound_error", error);
            }
        }
    }

    async fn dispatch(
        self: &Arc<Self>,
        from: &PeerKey,
        stream: &dyn Stream,
        frame: &[u8],
        silent: bool,
        relay_agreed: &mut bool,
    ) -> Result<bool, PeerError> {
        let message = match super::relay::decode(frame)? {
            super::relay::WireMessage::Core(message) => *message,
            super::relay::WireMessage::Relay(message) => {
                if !*relay_agreed {
                    self.finding(
                        "relay_not_agreed",
                        "a relay message on a stream that did not agree on relay-items was dropped",
                    );
                    return Ok(false);
                }
                return match message {
                    RelayMessage::Put {
                        kind,
                        target,
                        payload,
                        ..
                    } => {
                        if let Some(ack) =
                            super::relay::hold(self, from, kind, target, payload).await?
                        {
                            stream.send(super::relay::encode(&ack)?).await?;
                            Ok(true)
                        } else {
                            stream.close();
                            Ok(false)
                        }
                    }
                    RelayMessage::Items { items, .. } => {
                        let ids = super::relay::receive_items(self, from, &items).await?;
                        if ids.is_empty() {
                            return Ok(false);
                        }
                        stream
                            .send(super::relay::encode(&RelayMessage::Taken { v: 1, ids })?)
                            .await?;
                        Ok(true)
                    }
                    RelayMessage::Ack { .. } | RelayMessage::Taken { .. } => {
                        self.finding("unsupported_message", "ignored an unexpected relay reply");
                        Ok(false)
                    }
                };
            }
            super::relay::WireMessage::Other => {
                self.finding("unsupported_message", "ignored an unsupported core frame");
                return Ok(false);
            }
        };
        match message {
            CoreMessage::Heartbeat { .. } => {
                self.receive_presence(from, from).await?;
            }
            CoreMessage::Hello { capabilities, .. } => {
                *relay_agreed = super::relay::relay_configured(self)
                    && super::relay::is_relay_feature(&capabilities.features);
                let reply = FriendzMessage::Core(CoreMessage::HelloOk {
                    v: 1,
                    node_id: self
                        .key()
                        .canonical_text()
                        .map_err(|_| PeerError::Invalid("invalid local key"))?,
                    username: Some(self.options.identity.name.clone()),
                    avatar_blob_id: None,
                    capabilities: super::relay::local_capabilities(self),
                });
                stream.send(frame::encode(&reply)?).await?;
                if *relay_agreed && capabilities.features.get("relay-pull") == Some(&1) {
                    super::relay::serve_target(self, from, stream).await?;
                    return Ok(true);
                }
                if capabilities.features.get("relay-pull") == Some(&1) {
                    stream.close();
                }
            }
            CoreMessage::FriendRequest {
                request_id: None, ..
            } => {
                self.finding(
                    "friend_request_without_id",
                    "a friend-request without a request id was dropped",
                );
            }
            CoreMessage::FriendAccept {
                request_id: None, ..
            }
            | CoreMessage::FriendReject {
                request_id: None, ..
            } => {
                self.finding(
                    "outcome_without_id",
                    "a friend outcome without a request id was dropped",
                );
            }
            _ => {
                let now = self.options.clock.now();
                if let Some(event) = proof::event(from, &message, now)? {
                    let accepted = matches!(
                        &event,
                        RelayEvent::Outcome(outcome) if outcome.outcome == FriendOutcome::Accepted
                    );
                    let evidence = proof::evidence(&message)?;
                    let mut state = self.state.lock().await;
                    let (kind, id) = match &event {
                        RelayEvent::Request(request) => {
                            ("incoming_friend_request", &request.request_id)
                        }
                        RelayEvent::Outcome(outcome) => {
                            ("friend_request_outcome", &outcome.request_id)
                        }
                    };
                    let scope = self.scope([from]);
                    let ids = decision_ids_for(
                        &self.options.ids.next("event"),
                        kind,
                        from,
                        id.as_str(),
                        None,
                    )
                    .map_err(PeerError::Invalid)?;
                    let request_id = id.as_str().to_owned();
                    let result = self
                        .social()
                        .receive_direct(
                            &scope,
                            from,
                            RelayDelivery::new(self.key().clone(), &evidence),
                            event,
                            now,
                            &ids,
                        )
                        .await;
                    match result {
                        Err(SocialError::OriginProof(error)) => {
                            use crate::social::OriginProofError::*;
                            self.finding(
                                match error {
                                    Missing => "friend_request_without_proof",
                                    Invalid => "friend_proof_invalid",
                                },
                                error,
                            );
                        }
                        Err(error) => self.finding(
                            match kind {
                                "incoming_friend_request" => "incoming_request_failed",
                                _ => "outcome_failed",
                            },
                            error,
                        ),
                        Ok((result, replayed)) => {
                            if result
                                .decision
                                .delta
                                .claim
                                .as_ref()
                                .is_some_and(|claim| claim.decision == "drop_expired")
                            {
                                self.finding(
                                    "friend_statement_expired",
                                    "a statement past its signed deadline was dropped",
                                );
                            }
                            if result.decision.delta.operations.is_empty() {
                                return Ok(false);
                            }
                            self.remember(&mut state, from.clone()).await?;
                            if !silent && replayed && kind == "incoming_friend_request" {
                                if let Some(body) =
                                    self.resolved_duplicate(from, &request_id).await?
                                {
                                    self.send(from, body).await?;
                                }
                            }
                            self.reconcile(&mut state).await?;
                            if accepted && !silent {
                                if let Err(error) = self.beat_to(&mut state, from).await {
                                    self.finding("presence_send_failed", error);
                                }
                            }
                            return Ok(!silent);
                        }
                    }
                }
            }
        }
        Ok(false)
    }

    async fn resolved_duplicate(
        &self,
        from: &PeerKey,
        id: &str,
    ) -> Result<Option<Value>, PeerError> {
        let snapshot = self.read(self.scope([from])).await?;
        if snapshot.edges.iter().any(|edge| {
            edge.deleted_at.is_none() && edge.status == crate::friend::FriendStatus::Blocked
        }) {
            return Ok(None);
        }
        let record = snapshot.pending_requests.iter().find(|record| {
            record.envelope.id == id
                && record.body.from.key == *from
                && record.envelope.deleted_at.is_none()
                && matches!(
                    record.body.status,
                    FriendRequestStatus::Accepted | FriendRequestStatus::Rejected
                )
        });
        Ok(record
            .map(|record| {
                friend_outcome_body(
                    self.key(),
                    record.body.status == FriendRequestStatus::Accepted,
                    Some(&self.options.identity),
                    id,
                    record.envelope.updated_at,
                    record.body.expires_at.map(|at| at.get()),
                )
            })
            .transpose()?)
    }
}
