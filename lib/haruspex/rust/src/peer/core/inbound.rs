use std::sync::Arc;

use crate::{
    identity::PeerKey,
    protocol::{
        kinds::{
            admin::{self, AdminMessage, AdminResult},
            app_membership::MembershipMessage,
            avatar::AvatarMessage,
        },
        negotiate, CoreMessage, RelayMessage, GROUPS_FEATURE, INBOX_FEATURE, INBOX_VERSION,
    },
    social::{
        decision_ids_for, friend_outcome_body, Admission, DeltaOperation, DirectEvent,
        FriendOutcome, FriendRequestStatus, OriginProofError, Reachability, RecordId,
        RelayDelivery, RelayEvent, SocialDelta, SocialError, SocialLimitName, SocialRecordKind,
    },
};
use serde_json::Value;

use super::{
    devices::link::wire as link,
    devices::{AppDeviceIdentity, Sender},
    frame::{self, WireMessage},
    profile::{agrees_on_avatar, AvatarExchange},
    proof,
    relay::RELAY_PULL_FEATURE,
    Context, PeerError,
};
use crate::peer::Stream;

const INCOMING_IDLE_LIMIT: std::time::Duration = std::time::Duration::from_secs(180);

#[derive(Default)]
struct Session {
    relay_agreed: bool,
    relay_app_info: bool,
    /// the dedicated exchange that puts or pulls sealed admission copies.
    relay_admission: bool,
    /// a relay hub dialled to deliver held first friend requests and answers.
    relay_deliver: bool,
    avatar_agreed: bool,
    groups_agreed: bool,
    inbox_agreed: bool,
    /// both sides advertised the ticket exchange; sealed items may come direct.
    sealed_agreed: bool,
    started: bool,
    /// signed history an unknown device opened with to claim its person for a relay pull.
    /// held for this session only and checked at the pull; never stored.
    carried: Option<(PeerKey, Vec<crate::devices::DeviceOp>)>,
}

/// a hello that opens the dedicated admission exchange with a relay hub.
fn admission_hello(capabilities: &crate::protocol::Capabilities) -> bool {
    capabilities
        .features
        .contains_key(super::relay::RELAY_ADMISSION_FEATURE)
        && capabilities
            .features
            .get(crate::protocol::RELAY_ITEMS_FEATURE)
            .is_some_and(|version| *version >= 2)
}

/// a hello from a relay hub that dials to deliver held friend statements.
fn deliver_hello(capabilities: &crate::protocol::Capabilities) -> bool {
    capabilities
        .features
        .get(super::relay::RELAY_DELIVER_FEATURE)
        == Some(&1)
        && capabilities
            .features
            .get(crate::protocol::RELAY_ITEMS_FEATURE)
            .is_some_and(|version| *version >= 2)
}

impl Context {
    pub(super) async fn inbound(self: &Arc<Self>, device: &PeerKey, stream: &dyn Stream) {
        if let Err(error) = self.ensure_hydrated().await {
            self.finding("inbound_error", error);
            stream.close();
            return;
        }
        let mut arrived = None;
        let mut session = Session::default();
        loop {
            let frame = tokio::select! {
                biased;
                _ = self.network_stopped.cancelled() => break,
                frame = tokio::time::timeout(INCOMING_IDLE_LIMIT, stream.next_frame()) => {
                    match frame {
                        Ok(frame) => frame,
                        Err(_) => break,
                    }
                },
            };
            match frame {
                Ok(Some(frame)) => {
                    if !self.budget_frame(device, &frame).await {
                        stream.close();
                        return;
                    }
                    // the raw cap runs before any classification or json.
                    if frame::check_size(&frame).is_err() {
                        self.inbound_budget
                            .lock()
                            .unwrap()
                            .drop_frame("frame_oversize");
                        continue;
                    }
                    if self.app_data_oversize(&frame) {
                        continue;
                    }
                    let wire = match frame::decode_wire(&frame) {
                        Ok(wire) => wire,
                        Err(error) => {
                            self.finding("inbound_error", error);
                            continue;
                        }
                    };
                    match self.route(device, stream, &mut session, &frame, wire).await {
                        Ok(Some(from)) => arrived = Some(from),
                        Ok(None) => {}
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
        if let Some(from) = arrived {
            self.fire(super::timers::Timer::AppAccessReachable(Some(from.clone())));
            if self.options.knock_store.is_some() {
                self.fire(super::timers::Timer::KnockRefresh(from.clone()));
            }
            self.fire(super::timers::Timer::OutboxReachable(Some(from), None));
        }
    }

    async fn route(
        self: &Arc<Self>,
        device: &PeerKey,
        stream: &dyn Stream,
        session: &mut Session,
        frame: &[u8],
        wire: WireMessage,
    ) -> Result<Option<PeerKey>, PeerError> {
        if let WireMessage::Admin(message) = wire {
            session.started = true;
            let result = match message {
                Some(AdminMessage::Reply { .. }) => return Ok(None),
                Some(AdminMessage::Request { params, .. })
                    if device != self.options.signer.key() =>
                {
                    crate::peer::bridge::admin::remote(self, device, params)
                        .await
                        .map_or(AdminResult::Unavailable, |value| AdminResult::Ok { value })
                }
                _ => AdminResult::Unavailable,
            };
            stream
                .send(frame::encode_admin(AdminMessage::Reply {
                    v: admin::VERSION,
                    result,
                })?)
                .await?;
            return Ok(None);
        }
        let sender = self.resolve_device(device).await?;
        let opening = !std::mem::replace(&mut session.started, true);
        if opening
            && matches!(&wire, WireMessage::Core(message)
            if matches!(message.as_ref(), CoreMessage::Hello { capabilities, .. }
                if link::agrees(capabilities)))
        {
            self.drop_frame(frame);
            stream.close();
            return Ok(None);
        }
        if matches!(sender, Sender::Removed)
            || matches!(sender, Sender::Suspended(_)) && !matches!(&wire, WireMessage::Devices(_))
        {
            self.drop_frame(frame);
            stream.close();
            return Ok(None);
        }
        let sibling = matches!(sender, Sender::Sibling);
        if opening
            && self.sync_options().is_some()
            && (sibling || matches!(self.state.lock().await.reachability, Reachability::Open))
            && frame.len() <= crate::sync::messages::MAX_BYTES
        {
            if let WireMessage::Core(message) = &wire {
                if let CoreMessage::Hello { capabilities, .. } = message.as_ref() {
                    if let Some(version) = super::devices::sync::version(capabilities) {
                        self.accept_sync(device, stream, version, capabilities)
                            .await?;
                        return Ok(None);
                    }
                }
            }
        }
        let sibling_sync =
            sibling && self.sync_options().is_some() && matches!(&wire, WireMessage::Devices(_));
        if matches!(self.state.lock().await.reachability, Reachability::Nobody) && !sibling_sync {
            self.drop_frame(frame);
            stream.close();
            return Ok(None);
        }
        if let WireMessage::Devices(message) = wire {
            let claim = (opening
                && matches!(sender, Sender::Unknown)
                && message.identity != *device
                && message.ops.len() <= crate::protocol::codec::MAX_FRIEND_AUTHORITY)
                .then(|| (message.identity.clone(), message.ops.clone()));
            if !self
                .receive_device_ops(device, sender, message, stream, opening)
                .await?
            {
                match claim {
                    Some(claim) => session.carried = Some(claim),
                    None => self.drop_frame(frame),
                }
            }
            return Ok(None);
        }
        if let WireMessage::AppMembership(message) = wire {
            if opening
                || matches!(&sender, Sender::Friend(_))
                || matches!(&message, MembershipMessage::FriendStatusRequest { .. })
            {
                self.receive_app_membership(device, message, stream).await?;
            }
            // one request, at most one reply: an unanswered asker sees the close, not a wait.
            stream.close();
            return Ok(None);
        }
        if let WireMessage::Mutuals(message) = wire {
            let answered = match (&sender, message) {
                (Sender::Friend(asker), Some(query)) if opening => {
                    self.answer_mutuals(asker, frame.len(), query, stream)
                        .await?
                }
                // a later version is understood as one and left unanswered.
                (Sender::Friend(_), None) if opening => true,
                _ => false,
            };
            if !answered {
                self.drop_frame(frame);
            }
            stream.close();
            return Ok(None);
        }
        if let WireMessage::App { app, body } = wire {
            let verified = match sender {
                Sender::Friend(identity) => Some(identity),
                Sender::Sibling => Some(self.key().clone()),
                _ => match self.app_device_identity(device, None).await? {
                    AppDeviceIdentity::Active(identity) => Some(identity),
                    _ => None,
                },
            };
            let from = verified.as_ref().unwrap_or(device);
            match self
                .app_data_admission(&app, from, verified.is_some(), sibling)
                .await?
            {
                Some(false) => {
                    self.drop_frame(frame);
                    stream.close();
                    return Ok(None);
                }
                None if self.admit(from, frame).await? != Admission::Answer => {
                    stream.close();
                    return Ok(None);
                }
                _ => {}
            }
            self.deliver_app_data(from, app, body);
            return Ok(None);
        }
        if matches!(&wire, WireMessage::Core(message)
            if matches!(message.as_ref(), CoreMessage::KnockRequest { .. } | CoreMessage::KnockOutcome { .. }))
        {
            let WireMessage::Core(message) = wire else {
                unreachable!()
            };
            let (from, is_friend) = match sender {
                Sender::Friend(from) => Some((from, true)),
                Sender::Unknown
                    if matches!(
                        message.as_ref(),
                        CoreMessage::KnockRequest { app: Some(_), .. }
                    ) =>
                {
                    Some((device.clone(), false))
                }
                Sender::Unknown
                    if matches!(
                        message.as_ref(),
                        CoreMessage::KnockOutcome { app: Some(_), .. }
                    ) =>
                {
                    match self.app_device_identity(device, None).await? {
                        AppDeviceIdentity::Active(identity) => Some((identity, false)),
                        AppDeviceIdentity::Unproven => Some((device.clone(), false)),
                        AppDeviceIdentity::Refused => None,
                    }
                }
                _ => None,
            }
            .unwrap_or_else(|| (self.key().clone(), false));
            if from != *self.key()
                && !self
                    .refuses_version(&from, message.message_type(), stream, false)
                    .await
                && self
                    .receive_knock(&from, is_friend, device, *message, Some(stream), None)
                    .await?
            {
                return Ok(None);
            }
            self.drop_frame(frame);
            stream.close();
            return Ok(None);
        }
        if matches!(&wire, WireMessage::Core(message)
            if matches!(message.as_ref(), CoreMessage::InviteRequest { .. }))
        {
            let WireMessage::Core(message) = wire else {
                unreachable!()
            };
            let caller = match sender {
                Sender::Friend(from) => Some((from, true)),
                Sender::Unknown => Some((device.clone(), false)),
                _ => None,
            };
            if let Some((from, is_friend)) = caller {
                if from != *self.key()
                    && !self
                        .refuses_version(&from, message.message_type(), stream, false)
                        .await
                    && self
                        .receive_invite(&from, is_friend, device, *message, stream)
                        .await?
                {
                    return Ok(None);
                }
            }
            self.drop_frame(frame);
            stream.close();
            return Ok(None);
        }
        if sibling
            && !matches!(&wire, WireMessage::Avatar(_) | WireMessage::SealTickets(_))
            && !matches!(&wire, WireMessage::Relay(RelayMessage::Items { .. }))
            && !matches!(&wire, WireMessage::Core(message)
                if matches!(message.as_ref(), CoreMessage::Hello { capabilities, .. }
                    if agrees_on_avatar(&capabilities.features)))
        {
            return Ok(None);
        }
        let unknown = matches!(sender, Sender::Unknown);
        let mut from = match &sender {
            Sender::Friend(identity) => identity,
            Sender::Sibling => self.key(),
            _ => device,
        }
        .clone();
        let quiet =
            unknown && matches!(self.state.lock().await.reachability, Reachability::Friends);
        if let WireMessage::Core(message) = &wire {
            if let Some(claim) =
                proof::claimed_author(message).filter(|_| self.options.devices.is_some())
            {
                let Ok(claim) = PeerKey::parse(claim) else {
                    self.drop_frame(frame);
                    return Ok(None);
                };
                if claim == *self.key() || !unknown && from != claim {
                    self.drop_frame(frame);
                    return Ok(None);
                }
                if quiet && claim != *device && message.friend_authority().is_empty() {
                    self.drop_frame(frame);
                    return Ok(None);
                }
                from = claim;
            }
        }
        let relay_info_exchange = !sibling
            && (opening
                && matches!(&wire, WireMessage::Core(message)
                    if matches!(message.as_ref(), CoreMessage::Hello { capabilities, .. }
                        if capabilities.features.contains_key(super::relay::RELAY_APP_INFO_FEATURE)
                            && capabilities.features.get(crate::protocol::RELAY_ITEMS_FEATURE)
                                .is_some_and(|version| *version >= 2)))
                || session.relay_app_info
                    && matches!(
                        &wire,
                        WireMessage::Relay(
                            RelayMessage::Info { .. }
                                | RelayMessage::Get {
                                    by: crate::protocol::RelayGetBy::Locator { .. },
                                    ..
                                }
                        )
                    ));
        // an applicant hands a sealed request to a relay hub it may not know, and an authority
        // pulls the copies addressed to it; neither exchange admits the dialler as a contact.
        let admission_exchange = !sibling
            && (opening
                && matches!(&wire, WireMessage::Core(message)
                    if matches!(message.as_ref(), CoreMessage::Hello { capabilities, .. }
                        if admission_hello(capabilities)))
                || session.relay_admission
                    && matches!(&wire, WireMessage::Relay(RelayMessage::Put { kind, .. })
                        if kind == crate::relay::admission::KIND));
        // a relay hub delivering held first requests and answers is not admitted as a contact
        // either; only the items exchange runs on it.
        let deliver_exchange = !sibling
            && (opening
                && matches!(&wire, WireMessage::Core(message)
                    if matches!(message.as_ref(), CoreMessage::Hello { capabilities, .. }
                        if deliver_hello(capabilities)))
                || session.relay_deliver
                    && matches!(&wire, WireMessage::Relay(RelayMessage::Items { .. })));
        if deliver_exchange && matches!(self.state.lock().await.reachability, Reachability::Nobody)
        {
            self.drop_frame(frame);
            stream.close();
            return Ok(None);
        }
        let silent = if sibling {
            true
        } else if relay_info_exchange || admission_exchange || deliver_exchange {
            let snapshot = self.read(self.scope([&from])).await?;
            if snapshot.edges.iter().any(|edge| {
                edge.deleted_at.is_none()
                    && edge.peer_key.as_ref() == Some(&from)
                    && edge.status == crate::friend::FriendStatus::Blocked
            }) {
                self.drop_frame(frame);
                stream.close();
                return Ok(None);
            }
            true
        } else {
            match self.admit(&from, frame).await? {
                Admission::Drop => {
                    stream.close();
                    return Ok(None);
                }
                Admission::Answer => quiet,
                Admission::ProcessSilently => true,
            }
        };
        if quiet {
            self.drop_frame(frame);
        }
        if let Some(kind) = wire.kind() {
            if !sibling && self.refuses_version(&from, kind, stream, silent).await {
                stream.close();
                return Ok(None);
            }
        }
        let friend = matches!(&sender, Sender::Friend(peer) if peer == &from) && !silent;
        self.dispatch(
            &from,
            device,
            stream,
            wire,
            (silent, quiet, friend),
            session,
        )
        .await
        .map(|admitted| (admitted && !session.relay_deliver).then_some(from))
    }

    #[allow(clippy::too_many_arguments)]
    async fn dispatch(
        self: &Arc<Self>,
        from: &PeerKey,
        device: &PeerKey,
        stream: &dyn Stream,
        wire: WireMessage,
        (silent, quiet, friend): (bool, bool, bool),
        session: &mut Session,
    ) -> Result<bool, PeerError> {
        let sibling = from == self.key() && self.options.devices.is_some();
        let message = match wire {
            WireMessage::Core(message) => *message,
            WireMessage::Group(message) => {
                if session.groups_agreed && !silent {
                    super::groups::receive(self, from, device, &message).await?;
                }
                return Ok(false);
            }
            WireMessage::Avatar(message) => {
                if let AvatarMessage::Request { hash, .. } = message {
                    if session.avatar_agreed && (!silent || sibling) {
                        self.serve_avatar(from, device, stream, hash).await?;
                    }
                }
                return Ok(false);
            }
            WireMessage::Relay(message) => {
                if session.relay_deliver {
                    let RelayMessage::Items { items, .. } = message else {
                        stream.close();
                        return Ok(false);
                    };
                    let ids = super::relay::receive_items(self, from, &items, true).await?;
                    if ids.is_empty() {
                        stream.close();
                    } else {
                        stream
                            .send(super::relay::encode(&RelayMessage::Taken { v: 1, ids })?)
                            .await?;
                    }
                    return Ok(false);
                }
                if std::mem::take(&mut session.inbox_agreed) {
                    let result = if silent {
                        Ok(())
                    } else {
                        self.answer_share(from, stream, message).await
                    };
                    stream.close();
                    return result.map(|()| false);
                }
                let sealed_only = !session.relay_agreed
                    && session.sealed_agreed
                    && matches!(&message, RelayMessage::Items { items, .. }
                        if items.iter().all(|item| item.kind == "haruspex:mls"));
                if !session.relay_agreed && !sealed_only {
                    self.finding(
                        "relay_not_agreed",
                        "a relay message on a stream that did not agree on relay-items was dropped",
                    );
                    return Ok(false);
                }
                return match message {
                    put @ RelayMessage::Put { .. } => {
                        if let Some(ack) = super::relay::hold(self, from, put).await? {
                            stream.send(super::relay::encode(&ack)?).await?;
                            Ok(true)
                        } else {
                            stream.close();
                            Ok(false)
                        }
                    }
                    RelayMessage::Items { items, .. } => {
                        let ids = super::relay::receive_items(self, from, &items, false).await?;
                        if ids.is_empty() {
                            // nothing to say taken: the hand-off ends here.
                            stream.close();
                            return Ok(false);
                        }
                        stream
                            .send(super::relay::encode(&RelayMessage::Taken { v: 1, ids })?)
                            .await?;
                        Ok(true)
                    }
                    request @ (RelayMessage::Get { .. }
                    | RelayMessage::List { .. }
                    | RelayMessage::Retract { .. }
                    | RelayMessage::Purge { .. }
                    | RelayMessage::Forget { .. }
                    | RelayMessage::Info { .. }) => {
                        let allowed = matches!(&request, RelayMessage::Info { .. })
                            || session.relay_app_info
                                && matches!(
                                    &request,
                                    RelayMessage::Get {
                                        by: crate::protocol::RelayGetBy::Locator { .. },
                                        ..
                                    }
                                );
                        if silent && !sibling && !allowed {
                            return Ok(false);
                        }
                        if let Some(reply) =
                            super::relay::serve(self, from, device, request).await?
                        {
                            stream.send(super::relay::encode(&reply)?).await?;
                        }
                        Ok(true)
                    }
                    _ => {
                        self.finding("unsupported_message", "ignored an unexpected relay reply");
                        Ok(false)
                    }
                };
            }
            WireMessage::Admin(_)
            | WireMessage::AppMembership(_)
            | WireMessage::Mutuals(_)
            | WireMessage::App { .. } => {
                unreachable!("app requests are admitted before peer dispatch")
            }
            WireMessage::Other | WireMessage::Devices(_) => {
                self.finding("unsupported_message", "ignored an unsupported core frame");
                return Ok(false);
            }
            #[cfg(feature = "seal")]
            WireMessage::SealTickets(message) => {
                if session.sealed_agreed {
                    super::sealed::answer(self, from, device, stream, message).await?;
                } else {
                    stream.close();
                }
                return Ok(false);
            }
            #[cfg(not(feature = "seal"))]
            WireMessage::SealTickets(_) => return Ok(false),
        };
        match message {
            CoreMessage::ProfileRequest { .. } if !silent => {
                self.reply_profile(from, stream).await?;
            }
            response @ CoreMessage::ProfileResponse { .. } if friend => {
                self.receive_profile(from, device, response, None).await?;
            }
            CoreMessage::Heartbeat { .. } => {
                let arrival = self.receive_presence(from, device).await?;
                if friend {
                    self.start_avatar_exchange(
                        from,
                        if arrival {
                            AvatarExchange::Arrival
                        } else {
                            AvatarExchange::Learned
                        },
                    );
                }
            }
            CoreMessage::Hello {
                capabilities,
                avatar_blob_id,
                ..
            } => {
                session.relay_app_info = capabilities
                    .features
                    .contains_key(super::relay::RELAY_APP_INFO_FEATURE)
                    && capabilities
                        .features
                        .get(crate::protocol::RELAY_ITEMS_FEATURE)
                        .is_some_and(|version| *version >= 2);
                session.relay_admission = !sibling && admission_hello(&capabilities);
                session.relay_deliver =
                    !sibling && !session.relay_admission && deliver_hello(&capabilities);
                self.observe_version(from, &capabilities);
                session.relay_agreed = !sibling
                    && super::relay::relay_configured(self)
                    && super::relay::is_relay_feature(&capabilities.features);
                session.avatar_agreed = agrees_on_avatar(&capabilities.features);
                #[cfg(feature = "seal")]
                {
                    session.sealed_agreed =
                        self.options.chat.is_some() && super::sealed::agrees(&capabilities);
                    if session.sealed_agreed && (!silent || sibling) {
                        super::sealed::start_sync(self, from);
                    }
                }
                let local = self
                    .profile_capabilities(
                        super::relay::local_capabilities(self),
                        friend.then_some(from),
                    )
                    .await?;
                let local = if session.relay_deliver {
                    local
                        .with_feature(
                            crate::protocol::RELAY_ITEMS_FEATURE,
                            crate::protocol::RELAY_ITEMS_VERSION,
                        )
                        .with_feature(super::relay::RELAY_DELIVER_FEATURE, 1)
                } else {
                    local
                };
                let agreed = negotiate(Some(&local.features), Some(&capabilities.features));
                session.groups_agreed = agreed.supports(GROUPS_FEATURE).is_some();
                // the dedicated inbox exchange must never fall through to generic relay intake.
                session.inbox_agreed = capabilities.features.len() == 1
                    && agreed.supports(INBOX_FEATURE) == Some(INBOX_VERSION);
                let avatar = if session.avatar_agreed && (!silent || sibling) {
                    self.advertised_avatar(from).await?
                } else {
                    None
                };
                let reply = CoreMessage::HelloOk {
                    v: 1,
                    node_id: self
                        .key()
                        .canonical_text()
                        .map_err(|_| PeerError::Invalid("invalid local key"))?,
                    username: None,
                    avatar_blob_id: avatar,
                    capabilities: local,
                };
                stream.send(frame::encode(&reply)?).await?;
                if !silent && self.options.knock_store.is_some() {
                    self.fire(super::timers::Timer::KnockRefresh(from.clone()));
                }
                if !session.relay_admission
                    && !session.relay_deliver
                    && !capabilities
                        .features
                        .contains_key(super::relay::RELAY_APP_INFO_FEATURE)
                    && capabilities
                        .features
                        .get(crate::protocol::RELAY_ITEMS_FEATURE)
                        .is_some_and(|version| *version >= 2)
                {
                    self.fire(super::timers::Timer::RelayAppRefresh(from.clone()));
                }
                if session.avatar_agreed
                    && !silent
                    && self
                        .learn_avatar(
                            from,
                            avatar_blob_id.as_deref(),
                            capabilities.profile_revision.is_some(),
                        )
                        .await?
                        .is_some()
                {
                    self.start_avatar_exchange(from, AvatarExchange::Learned);
                }
                if friend {
                    self.observe_profile_revision(from, device, &capabilities);
                }
                if session.avatar_agreed && !silent && !sibling {
                    self.start_group_pictures(from);
                }
                if capabilities.features.get(RELAY_PULL_FEATURE) == Some(&1) {
                    if session.relay_agreed
                        && !self
                            .refuses_version(from, RELAY_PULL_FEATURE, stream, silent)
                            .await
                    {
                        let carried = session
                            .carried
                            .take()
                            .filter(|_| from == device && !session.relay_admission);
                        let (peer, proof) = match carried {
                            Some((identity, ops))
                                if super::relay::carried_proves(self, &identity, device, &ops)
                                    .await? =>
                            {
                                (identity, Some(ops))
                            }
                            _ => (from.clone(), None),
                        };
                        super::relay::serve_target(
                            self,
                            &peer,
                            device,
                            stream,
                            session.relay_admission,
                            proof.as_deref(),
                        )
                        .await?;
                        return Ok(true);
                    }
                    stream.close();
                } else if session.relay_agreed && !silent && self.options.devices.is_some() {
                    super::relay::push_on_arrival(self, from, device);
                }
            }
            CoreMessage::HelloOk {
                capabilities,
                avatar_blob_id,
                ..
            } => {
                self.observe_version(from, &capabilities);
                if friend {
                    self.observe_avatar_reply(from, device, &capabilities, avatar_blob_id);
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
            CoreMessage::FriendRemove {
                removed_at,
                signature,
                ..
            } => {
                if friend {
                    return self
                        .receive_removal(from, device, removed_at, signature.as_ref())
                        .await;
                }
            }
            _ => {
                let now = self.options.clock.now();
                if let Some(event) = proof::event(from, &message, now)? {
                    let incoming_request = matches!(&event, RelayEvent::Request(_));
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
                    let (apps, mutuals) = match &message {
                        CoreMessage::FriendRequest { apps, ext, .. } => (
                            apps.as_ref(),
                            ext.as_ref().and_then(|ext| {
                                ext.get_raw(crate::social::mutuals::MUTUALS_TICKET_KEY)
                            }),
                        ),
                        _ => (None, None),
                    };
                    let result = match self.prove_direct(from, device, &evidence, event).await? {
                        Ok(proved) => {
                            if incoming_request {
                                let mut tx = self.options.store.begin().await?;
                                let ignored =
                                    self.is_ignored_identity(tx.as_mut(), from, now).await;
                                tx.rollback().await;
                                if ignored? {
                                    self.request_suppressed();
                                    return Ok(false);
                                }
                            }
                            self.social()
                                .receive_verified_direct(&scope, proved, now, &ids, apps, mutuals)
                                .await
                        }
                        Err(error) => Err(error),
                    };
                    match result {
                        Err(SocialError::OriginProof(error)) => {
                            use crate::social::OriginProofError::*;
                            if !quiet {
                                self.finding(
                                    match error {
                                        Missing => "friend_request_without_proof",
                                        Invalid => "friend_proof_invalid",
                                    },
                                    error,
                                );
                            }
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
                            if !incoming_request {
                                self.outbox_delivered(
                                    &request_id,
                                    super::outbound::FRIEND_OUTBOX,
                                    from,
                                )
                                .await?;
                            }
                            self.remember(&mut state, from.clone()).await?;
                            if incoming_request {
                                let known = state.known.iter().cloned().collect::<Vec<_>>();
                                self.cap_pending(&known).await?;
                            }
                            if accepted {
                                self.adopt_authority(from).await?;
                                #[cfg(feature = "seal")]
                                super::sealed::start_sync(self, from);
                                self.friendship_line(from, "again").await?;
                            }
                            if !silent && replayed && kind == "incoming_friend_request" {
                                if let Some(body) =
                                    self.resolved_duplicate(from, &request_id).await?
                                {
                                    self.send(from, body).await?;
                                }
                            }
                            self.reconcile(&mut state).await?;
                            self.capture_local_change(&state).await;
                            // tell subscribers now: the stream's own notice waits for the
                            // presence dials below and for the sender to end the stream.
                            self.changed();
                            if accepted && !silent {
                                if let Err(error) = self.beat_to(&mut state, from).await {
                                    self.finding("presence_send_failed", error);
                                }
                                self.greet_friend(from, Some(device));
                            }
                            if incoming_request && !silent {
                                self.ask_mutuals(None);
                            }
                            return Ok(!silent);
                        }
                    }
                }
            }
        }
        Ok(false)
    }

    async fn prove_direct(
        &self,
        author: &PeerKey,
        device: &PeerKey,
        evidence: &[u8],
        event: RelayEvent,
    ) -> Result<Result<DirectEvent, SocialError>, PeerError> {
        let _gate = self.directory.gate.lock().await;
        let held = self.held_authority(author).await?;
        let proof = DirectEvent::verify(
            author,
            device,
            RelayDelivery::new(self.key().clone(), evidence),
            event,
            &held,
        );
        if let Ok(proved) = &proof {
            if !self.keep_authority(author, proved.proved()).await? {
                return Ok(Err(SocialError::OriginProof(OriginProofError::Invalid)));
            }
        }
        Ok(proof)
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

    /// past the `pendingRequests` limit the oldest unanswered requests are ignored (soft-deleted,
    /// never answered) and counted as a finding: a request arrives from the network, not a command.
    pub(super) async fn cap_pending(&self, known: &[PeerKey]) -> Result<(), PeerError> {
        let cap = self.options.limits.get(SocialLimitName::PendingRequests);
        let scope = self.scope(known.iter());
        let mut tx = self.options.store.begin().await?;
        let result = async {
            let snapshot = tx.load(&scope).await?;
            let mut pending = snapshot
                .pending_requests
                .into_iter()
                .filter(|request| {
                    request.envelope.deleted_at.is_none()
                        && request.body.status == FriendRequestStatus::Pending
                })
                .collect::<Vec<_>>();
            pending.sort_by(|left, right| {
                left.body
                    .received_at
                    .get()
                    .cmp(&right.body.received_at.get())
                    .then_with(|| left.envelope.id.cmp(&right.envelope.id))
            });
            let overflow = pending.len().saturating_sub(cap);
            if overflow == 0 {
                return Ok::<_, PeerError>(Vec::new());
            }
            let ignored = pending.into_iter().take(overflow).collect::<Vec<_>>();
            let now = self.options.clock.now();
            tx.apply(SocialDelta {
                operations: ignored
                    .iter()
                    .map(|request| {
                        Ok(DeltaOperation::Tombstone {
                            record_kind: SocialRecordKind::PendingRequest,
                            id: RecordId::new(&request.envelope.id).map_err(PeerError::Invalid)?,
                            expected_rev: request.envelope.rev,
                            deleted_at: now,
                        })
                    })
                    .collect::<Result<Vec<_>, PeerError>>()?,
                ..SocialDelta::default()
            })
            .await?;
            Ok(ignored)
        }
        .await;
        let ignored = match result {
            Ok(ignored) => ignored,
            Err(error) => {
                tx.rollback().await;
                return Err(error);
            }
        };
        if ignored.is_empty() {
            tx.rollback().await;
            return Ok(());
        }
        tx.commit().await?;
        self.note_limit(SocialLimitName::PendingRequests);
        for _ in ignored {
            self.finding(
                "pending_requests_full",
                "the pending request list is full; the oldest request was ignored",
            );
        }
        Ok(())
    }
}
