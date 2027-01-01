use std::collections::{HashMap, HashSet};

use serde::Serialize;

use crate::{
    friend::FriendStatus,
    identity::PeerKey,
    peer::{avatar::hash, Stream},
    protocol::{
        kinds::avatar::{AvatarMessage, FEATURE, VERSION},
        BrowseCapability, Capabilities, CoreMessage, Features,
    },
    social::{
        is_avatar_reference, validate_avatar, ContactCardEvent, ContactProfile, ProfileField,
        Reachability, SocialSnapshot, UnixMillis,
    },
};

use super::{
    super::{devices::Sender, frame, groups, relay, Context, PeerError, State},
    friends,
};

#[derive(Serialize, zod_gen_derive::ZodSchema)]
#[non_exhaustive]
pub struct AvatarView {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar: Option<String>,
    #[serde(rename = "avatarPending", skip_serializing_if = "std::ops::Not::not")]
    pub avatar_pending: bool,
}

#[derive(Clone, Copy)]
pub(in crate::peer::core) enum AvatarExchange {
    Arrival,
    Reachable,
    Learned,
    Profile,
    Publish,
}

pub(in crate::peer::core) fn agrees(features: &Features) -> bool {
    features
        .get(FEATURE)
        .is_some_and(|&version| version >= VERSION)
}

pub(in crate::peer::core) fn reference(value: Option<&str>) -> Option<String> {
    value
        .filter(|value| is_avatar_reference(value))
        .map(str::to_ascii_lowercase)
}

fn friend_hash(snapshot: &SocialSnapshot, peer: &PeerKey) -> Option<String> {
    reference(
        friends(snapshot)
            .find(|edge| edge.peer_key.as_ref() == Some(peer))
            .and_then(|edge| edge.card.as_ref()?.avatar.as_deref()),
    )
}

pub(in crate::peer::core) fn is_avatar_data(data: &str) -> bool {
    data.starts_with("data:") && validate_avatar(data).is_ok()
}

impl Context {
    pub(in crate::peer::core) async fn put_avatar(&self, data: &str) -> Result<String, PeerError> {
        let hash = hash(data);
        self.options.avatar_store.put(&hash, data).await?;
        Ok(hash)
    }

    pub(in crate::peer::core) async fn sweep_avatars(
        &self,
        state: &mut State,
    ) -> Result<(), PeerError> {
        let snapshot = self.read(self.scope(state.known.iter())).await?;
        let store = &self.options.avatar_store;
        let keys = store.keys().await?;
        let cached: HashSet<_> = keys.iter().map(String::as_str).collect();
        let own = self.own_contact().await?;
        let refs: HashMap<_, _> = self.avatar_references(&snapshot, &own).collect();
        state
            .verified_avatars
            .retain(|peer, hash| refs.contains_key(peer) && cached.contains(hash.as_str()));
        for (&peer, hash) in &refs {
            if cached.contains(hash.as_str()) {
                state.verified_avatars.insert(peer.clone(), hash.clone());
            }
        }
        let peers: HashSet<_> = friends(&snapshot)
            .filter_map(|edge| edge.peer_key.as_ref())
            .collect();
        state
            .received_profile_revisions
            .retain(|peer, _| peers.contains(peer));
        if !keys.is_empty() {
            let kept: HashSet<_> = groups::pictures(self, None)
                .await?
                .into_iter()
                .chain(refs.into_values())
                .chain(state.verified_avatars.values().cloned())
                .collect();
            for hash in keys {
                if !kept.contains(&hash) {
                    store.delete(&hash).await?;
                }
            }
        }
        Ok(())
    }

    /// the held pictures this peer references: its own (when held) and every other one the sweep
    /// keeps (friends' and groups' pictures), each hash once and never both.
    pub(in crate::peer::core) async fn avatar_holdings(
        &self,
        state: &State,
    ) -> Result<(Option<String>, HashSet<String>), PeerError> {
        let snapshot = self.read(self.scope(state.known.iter())).await?;
        let own_profile = self.own_contact().await?;
        let own = reference(own_profile.avatar.as_deref());
        let mut others: HashSet<_> = groups::pictures(self, None)
            .await?
            .into_iter()
            .chain(
                self.avatar_references(&snapshot, &own_profile)
                    .map(|(_, hash)| hash),
            )
            .chain(state.verified_avatars.values().cloned())
            .collect();
        if let Some(own) = &own {
            others.remove(own);
        }
        Ok((own, others))
    }

    fn avatar_references<'a>(
        &'a self,
        snapshot: &'a SocialSnapshot,
        own: &'a ContactProfile,
    ) -> impl Iterator<Item = (&'a PeerKey, String)> {
        friends(snapshot)
            .filter_map(|edge| {
                Some((
                    edge.peer_key.as_ref()?,
                    reference(edge.card.as_ref()?.avatar.as_deref())?,
                ))
            })
            .chain(reference(own.avatar.as_deref()).map(|hash| (self.key(), hash)))
    }

    pub(in crate::peer::core) async fn avatar_views(
        &self,
        state: &State,
        snapshot: &SocialSnapshot,
        own: &ContactProfile,
    ) -> Result<HashMap<PeerKey, AvatarView>, PeerError> {
        let store = &self.options.avatar_store;
        let mut out = HashMap::new();
        for (peer, wanted) in self.avatar_references(snapshot, own) {
            let mut avatar = store.get(&wanted).await?;
            if avatar.is_none() {
                if let Some(previous) = state.verified_avatars.get(peer).filter(|h| *h != &wanted) {
                    avatar = store
                        .get(previous)
                        .await?
                        .filter(|data| is_avatar_data(data) && hash(data) == *previous);
                }
            }
            out.insert(
                peer.clone(),
                AvatarView {
                    avatar_pending: avatar.is_none(),
                    avatar,
                },
            );
        }
        Ok(out)
    }

    /// the group pictures by hash, for the groups this peer owns or is a member of.
    pub(in crate::peer::core) async fn group_avatar_views(
        &self,
    ) -> Result<HashMap<String, AvatarView>, PeerError> {
        let mut out = HashMap::new();
        for hash in groups::pictures(self, None).await? {
            let avatar = self.options.avatar_store.get(&hash).await?;
            out.insert(
                hash,
                AvatarView {
                    avatar_pending: avatar.is_none(),
                    avatar,
                },
            );
        }
        Ok(out)
    }

    pub(in crate::peer::core) async fn advertised_avatar(
        &self,
        peer: &PeerKey,
    ) -> Result<Option<String>, PeerError> {
        let state = self.state.lock().await;
        if matches!(state.reachability, Reachability::Nobody) {
            return Ok(None);
        }
        if peer == self.key() {
            return self.stored_own_avatar().await;
        }
        let snapshot = self.read(self.scope([peer])).await?;
        self.offered_avatar(peer, &snapshot).await
    }

    pub(in crate::peer::core) async fn offered_avatar(
        &self,
        peer: &PeerKey,
        snapshot: &SocialSnapshot,
    ) -> Result<Option<String>, PeerError> {
        if !friends(snapshot).any(|edge| edge.peer_key.as_ref() == Some(peer))
            || !self
                .disclosed_fields(snapshot, true)?
                .contains(&ProfileField::Avatar)
        {
            return Ok(None);
        }
        self.stored_own_avatar().await
    }

    async fn stored_own_avatar(&self) -> Result<Option<String>, PeerError> {
        let Some(hash) = reference(self.own_contact().await?.avatar.as_deref()) else {
            return Ok(None);
        };
        Ok(self
            .options
            .avatar_store
            .get(&hash)
            .await?
            .is_some()
            .then_some(hash))
    }

    pub(in crate::peer::core) async fn serve_avatar(
        &self,
        peer: &PeerKey,
        device: &PeerKey,
        stream: &dyn Stream,
        hash: String,
    ) -> Result<(), PeerError> {
        let state = self.state.lock().await;
        let snapshot = self.read(self.scope([peer])).await?;
        let sibling = peer == self.key() && self.require_sync_peer(device).await.is_ok();
        if !sibling && !can_exchange(&state, &snapshot, peer) {
            return Ok(());
        }
        let friend = friends(&snapshot).any(|edge| edge.peer_key.as_ref() == Some(peer));
        let wanted = hash.to_ascii_lowercase();
        // the own picture goes to whom the profile allows; a group's picture only to its current members.
        let data = if ((sibling
            || self
                .disclosed_fields(&snapshot, friend)?
                .contains(&ProfileField::Avatar))
            && reference(self.own_contact().await?.avatar.as_deref()).as_deref() == Some(&wanted))
            || (!sibling && groups::serves_picture(self, peer, &wanted).await?)
        {
            self.options.avatar_store.get(&wanted).await?
        } else {
            None
        };
        stream
            .send(frame::encode_avatar(AvatarMessage::Reply {
                v: VERSION,
                hash,
                data,
            })?)
            .await?;
        Ok(())
    }

    pub(in crate::peer::core) async fn fetch_sibling_avatar(
        &self,
        device: &PeerKey,
    ) -> Result<(), PeerError> {
        let own = self.own_contact().await?;
        let Some(wanted) = reference(own.avatar.as_deref()) else {
            return Ok(());
        };
        if self.options.avatar_store.get(&wanted).await?.is_some() {
            return Ok(());
        }
        let mut state = self.state.lock().await;
        self.require_sync_peer(device).await?;
        let Ok(stream) = self.dial_friend(device, self.key()).await else {
            return Ok(());
        };
        let result = self.with_deadline(async {
            let hello = CoreMessage::Hello {
                v: 1,
                node_id: self.options.signer.key().canonical_text().map_err(|_| PeerError::Invalid("invalid device key"))?,
                username: None,
                avatar_blob_id: None,
                capabilities: Capabilities::new(BrowseCapability::Knock).with_feature(FEATURE, VERSION),
            };
            stream.send(frame::encode(&hello)?).await?;
            let Some(frame) = stream.next_frame().await? else { return Ok(()) };
            if !matches!(frame::decode_wire(&frame)?, frame::WireMessage::Core(reply)
                if matches!(reply.as_ref(), CoreMessage::HelloOk { capabilities, .. } if agrees(&capabilities.features)))
            {
                return Ok(());
            }
            stream.send(frame::encode_avatar(AvatarMessage::Request { v: VERSION, hash: wanted.clone() })?).await?;
            let Some(frame) = stream.next_frame().await? else { return Ok(()) };
            self.require_sync_peer(device).await?;
            if self.own_contact().await?.avatar.as_deref() != Some(&wanted) {
                return Ok(());
            }
            if let Some(data) = checked_reply(frame::decode_wire(&frame), &wanted) {
                if let Some(data) = data {
                    self.options.avatar_store.put(&wanted, &data).await?;
                    self.sweep_avatars(&mut state).await?;
                }
            } else {
                self.finding("avatar_invalid", "an invalid avatar reply was dropped");
            }
            Ok(())
        }).await;
        stream.close();
        result
    }

    pub(in crate::peer::core) async fn learn_avatar(
        &self,
        peer: &PeerKey,
        value: Option<&str>,
        revision_aware: bool,
    ) -> Result<Option<String>, PeerError> {
        // a revision-aware peer may know the profile hash without having the bytes to offer.
        if value.is_none() && revision_aware {
            return Ok(None);
        }
        let hash = reference(value);
        if value.is_some() && hash.is_none() {
            self.finding(
                "avatar_invalid",
                "an invalid avatar advertisement was dropped",
            );
            return Ok(None);
        }
        let mut state = self.state.lock().await;
        let snapshot = self.read(self.scope([peer])).await?;
        let Some(edge) = friends(&snapshot).find(|edge| edge.peer_key.as_ref() == Some(peer))
        else {
            return Ok(None);
        };
        if !can_exchange(&state, &snapshot, peer) {
            return Ok(None);
        }
        if edge.card.as_ref().and_then(|card| card.avatar.as_ref()) != hash.as_ref() {
            let mut card = match &edge.card {
                Some(card) => card.clone(),
                None => ContactProfile {
                    name: peer
                        .canonical_text()
                        .map_err(|_| PeerError::Invalid("invalid friend key"))?,
                    bio: None,
                    accent: None,
                    avatar: None,
                },
            };
            card.avatar = hash.clone();
            self.social()
                .store_contact_card(
                    &ContactCardEvent {
                        peer: peer.clone(),
                        card,
                        authenticated: true,
                    },
                    &self.scope([peer]),
                    self.options.clock.now(),
                )
                .await?;
            self.sweep_avatars(&mut state).await?;
        }
        Ok(hash)
    }

    pub(in crate::peer::core) fn start_avatar_exchange(
        &self,
        peer: &PeerKey,
        mode: AvatarExchange,
    ) {
        let ctx = self.weak.clone();
        let peer = peer.clone();
        self.tasks.lock().unwrap().spawn_on(
            async move {
                if let Some(ctx) = ctx.upgrade() {
                    let _changed = ctx.changed_on_return();
                    let exchange = async {
                        ctx.ensure_hydrated().await?;
                        let (peer, mode) = if matches!(mode, AvatarExchange::Reachable) {
                            match ctx.resolve_device(&peer).await? {
                                Sender::Friend(peer) => (peer, AvatarExchange::Arrival),
                                _ => return Ok(()),
                            }
                        } else {
                            (peer, mode)
                        };
                        ctx.exchange_avatar(&peer, mode).await
                    };
                    if let Err(error) = exchange.await {
                        ctx.finding("avatar_exchange_failed", error);
                    }
                }
            },
            &self.runtime,
        );
    }

    pub(in crate::peer::core) fn observe_avatar_reply(
        &self,
        peer: &PeerKey,
        device: &PeerKey,
        capabilities: &Capabilities,
        hash: Option<String>,
    ) {
        self.observe_profile_revision(peer, device, capabilities);
        if !agrees(&capabilities.features) {
            return;
        }
        let revision_aware = capabilities.profile_revision.is_some();
        let peer = peer.clone();
        let ctx = self.weak.clone();
        self.tasks.lock().unwrap().spawn_on(
            async move {
                let Some(ctx) = ctx.upgrade() else { return };
                let _changed = ctx.changed_on_return();
                match ctx
                    .learn_avatar(&peer, hash.as_deref(), revision_aware)
                    .await
                {
                    Ok(Some(_)) => ctx.start_avatar_exchange(&peer, AvatarExchange::Learned),
                    Ok(None) => {}
                    Err(error) => ctx.finding("avatar_exchange_failed", error),
                }
                if let Err(error) = ctx.fetch_group_pictures(&peer).await {
                    ctx.finding("avatar_exchange_failed", error);
                }
            },
            &self.runtime,
        );
    }

    async fn exchange_avatar(&self, peer: &PeerKey, mode: AvatarExchange) -> Result<(), PeerError> {
        let _exchange = {
            use std::collections::hash_map::Entry;
            match self.avatar_exchanges.lock().unwrap().entry(peer.clone()) {
                Entry::Occupied(mut entry) => {
                    *entry.get_mut() |= matches!(mode, AvatarExchange::Profile);
                    return Ok(());
                }
                Entry::Vacant(entry) => {
                    entry.insert(false);
                }
            }
            ExchangeGuard { ctx: self, peer }
        };
        let wanted = {
            let state = self.state.lock().await;
            let snapshot = self.read(self.scope([peer])).await?;
            if matches!(state.reachability, Reachability::Nobody)
                || !friends(&snapshot).any(|edge| edge.peer_key.as_ref() == Some(peer))
            {
                return Ok(());
            }
            friend_hash(&snapshot, peer)
        };
        let offered = self.advertised_avatar(peer).await?;
        let announce = matches!(mode, AvatarExchange::Arrival | AvatarExchange::Publish);
        let missing = self.missing_avatar(peer, wanted.as_deref()).await?;
        if !announce && !missing {
            return Ok(());
        }
        let profile_only = matches!(mode, AvatarExchange::Arrival) && offered.is_none() && !missing;
        let (device, stream) = match self.dial_identity_device(peer).await {
            Ok(stream) => stream,
            Err(error) => {
                tracing::debug!(%error, "avatar exchange peer unavailable");
                return Ok(());
            }
        };
        let result = self
            .within_exchange_deadline(self.exchange_avatar_on(
                peer,
                &device,
                stream.as_ref(),
                offered,
                profile_only,
            ))
            .await;
        stream.close();
        result
    }

    /// runs one exchange for at most ten seconds; running out of time is not an error.
    pub(super) async fn within_exchange_deadline<T: Default>(
        &self,
        work: impl std::future::Future<Output = Result<T, PeerError>>,
    ) -> Result<T, PeerError> {
        let at = UnixMillis::new(
            (self.options.clock.now().get() + 10_000).min(crate::social::MAX_UNIX_MILLIS),
        )
        .map_err(PeerError::Invalid)?;
        let (expired, timeout) = tokio::sync::oneshot::channel();
        let timer = self.options.clock.schedule(
            at,
            Box::new(move || {
                let _ = expired.send(());
            }),
        );
        let result = tokio::select! {
            result = work => result,
            _ = timeout => Ok(T::default()),
        };
        timer.cancel();
        result
    }

    /// as a member: fetches the pictures of the groups `owner` owns that are not held yet.
    pub(in crate::peer::core) fn start_group_pictures(&self, owner: &PeerKey) {
        let ctx = self.weak.clone();
        let owner = owner.clone();
        self.tasks.lock().unwrap().spawn_on(
            async move {
                if let Some(ctx) = ctx.upgrade() {
                    let _changed = ctx.changed_on_return();
                    if let Err(error) = ctx.fetch_group_pictures(&owner).await {
                        ctx.finding("avatar_exchange_failed", error);
                    }
                }
            },
            &self.runtime,
        );
    }

    async fn fetch_group_pictures(&self, owner: &PeerKey) -> Result<(), PeerError> {
        let snapshot = self.read(self.scope([owner])).await?;
        if !friends(&snapshot).any(|edge| edge.peer_key.as_ref() == Some(owner)) {
            return Ok(());
        }
        for hash in groups::pictures(self, Some(owner)).await? {
            if !self.missing_avatar(owner, Some(&hash)).await? {
                continue;
            }
            let Ok((device, stream)) = self.dial_identity_device(owner).await else {
                return Ok(());
            };
            let result = self
                .within_exchange_deadline(self.fetch_group_picture(
                    owner,
                    &device,
                    stream.as_ref(),
                    &hash,
                ))
                .await;
            stream.close();
            result?;
        }
        Ok(())
    }

    async fn fetch_group_picture(
        &self,
        owner: &PeerKey,
        device: &PeerKey,
        stream: &dyn Stream,
        wanted: &str,
    ) -> Result<(), PeerError> {
        if !self
            .greet(owner, device, stream, None, false)
            .await?
            .is_some_and(|(capabilities, _)| agrees(&capabilities.features))
        {
            return Ok(());
        }
        let Some(reply) = request_avatar(stream, wanted).await? else {
            return Ok(());
        };
        let mut state = self.state.lock().await;
        if !matches!(state.reachability, Reachability::Nobody)
            && groups::pictures(self, Some(owner))
                .await?
                .iter()
                .any(|hash| hash == wanted)
        {
            self.keep_reply(&mut state, owner, wanted, reply).await?;
        }
        Ok(())
    }

    /// greets `peer` and answers what its hello-ok advertises.
    async fn greet(
        &self,
        peer: &PeerKey,
        device: &PeerKey,
        stream: &dyn Stream,
        offered: Option<String>,
        profile_only: bool,
    ) -> Result<Option<(Capabilities, Option<String>)>, PeerError> {
        let mut capabilities = relay::local_capabilities(self);
        if profile_only {
            capabilities
                .features
                .remove(crate::protocol::SEAL_TICKETS_FEATURE);
        }
        let hello = CoreMessage::Hello {
            v: 1,
            node_id: self
                .key()
                .canonical_text()
                .map_err(|_| PeerError::Invalid("invalid local key"))?,
            username: None,
            avatar_blob_id: offered,
            capabilities: self.profile_capabilities(capabilities, Some(peer)).await?,
        };
        stream.send(frame::encode(&hello)?).await?;
        let Some(payload) = stream.next_frame().await? else {
            return Ok(None);
        };
        let frame::WireMessage::Core(reply) = frame::decode_wire(&payload)? else {
            return Ok(None);
        };
        let CoreMessage::HelloOk {
            capabilities,
            avatar_blob_id,
            ..
        } = *reply
        else {
            return Ok(None);
        };
        self.observe_version(peer, &capabilities);
        self.observe_profile_revision(peer, device, &capabilities);
        Ok(Some((capabilities, avatar_blob_id)))
    }

    /// stores a valid reply's picture, or remembers the hash as rejected from `peer`.
    async fn keep_reply(
        &self,
        state: &mut State,
        peer: &PeerKey,
        wanted: &str,
        reply: Result<frame::WireMessage, crate::protocol::CodecError>,
    ) -> Result<(), PeerError> {
        match checked_reply(reply, wanted) {
            Some(Some(data)) => {
                self.options.avatar_store.put(wanted, &data).await?;
                self.sweep_avatars(state).await?;
            }
            Some(None) => {}
            None => {
                state
                    .rejected_avatars
                    .insert((peer.clone(), wanted.to_owned()));
                self.finding("avatar_invalid", "an invalid avatar reply was dropped");
            }
        }
        Ok(())
    }

    async fn missing_avatar(
        &self,
        peer: &PeerKey,
        wanted: Option<&str>,
    ) -> Result<bool, PeerError> {
        let Some(hash) = wanted else { return Ok(false) };
        let state = self.state.lock().await;
        Ok(!matches!(state.reachability, Reachability::Nobody)
            && !state
                .rejected_avatars
                .contains(&(peer.clone(), hash.to_owned()))
            && self.options.avatar_store.get(hash).await?.is_none())
    }

    async fn exchange_avatar_on(
        &self,
        peer: &PeerKey,
        device: &PeerKey,
        stream: &dyn Stream,
        offered: Option<String>,
        profile_only: bool,
    ) -> Result<(), PeerError> {
        let Some((capabilities, advertised)) = self
            .greet(peer, device, stream, offered, profile_only)
            .await?
        else {
            return Ok(());
        };
        if !agrees(&capabilities.features) {
            return Ok(());
        }
        let wanted = self
            .learn_avatar(
                peer,
                advertised.as_deref(),
                capabilities.profile_revision.is_some(),
            )
            .await?;
        let Some(wanted) = wanted else { return Ok(()) };
        if !self.missing_avatar(peer, Some(&wanted)).await? {
            return Ok(());
        }
        let Some(reply) = request_avatar(stream, &wanted).await? else {
            return Ok(());
        };
        let mut state = self.state.lock().await;
        let snapshot = self.read(self.scope([peer])).await?;
        if !can_exchange(&state, &snapshot, peer)
            || friend_hash(&snapshot, peer).as_deref() != Some(&wanted)
        {
            return Ok(());
        }
        self.keep_reply(&mut state, peer, &wanted, reply).await
    }
}

/// asks for one picture and answers the decoded reply, or `None` when the stream ended.
async fn request_avatar(
    stream: &dyn Stream,
    wanted: &str,
) -> Result<Option<Result<frame::WireMessage, crate::protocol::CodecError>>, PeerError> {
    let request = AvatarMessage::Request {
        v: VERSION,
        hash: wanted.to_owned(),
    };
    stream.send(frame::encode_avatar(request)?).await?;
    Ok(stream
        .next_frame()
        .await?
        .map(|payload| frame::decode_wire(&payload)))
}

fn checked_reply(
    reply: Result<frame::WireMessage, crate::protocol::CodecError>,
    wanted: &str,
) -> Option<Option<String>> {
    match reply {
        Ok(frame::WireMessage::Avatar(AvatarMessage::Reply {
            hash: received,
            data,
            ..
        })) if wanted.eq_ignore_ascii_case(&received)
            && data
                .as_ref()
                .is_none_or(|data| is_avatar_data(data) && hash(data) == wanted) =>
        {
            Some(data)
        }
        _ => None,
    }
}

pub(super) fn can_exchange(state: &State, snapshot: &SocialSnapshot, peer: &PeerKey) -> bool {
    if matches!(state.reachability, Reachability::Nobody) {
        return false;
    }
    let status = snapshot
        .edges
        .iter()
        .find(|edge| edge.deleted_at.is_none() && edge.peer_key.as_ref() == Some(peer))
        .map(|edge| edge.status);
    status != Some(FriendStatus::Blocked)
        && (matches!(state.reachability, Reachability::Open)
            || matches!(status, Some(FriendStatus::Accepted | FriendStatus::Allowed)))
}

struct ExchangeGuard<'a> {
    ctx: &'a Context,
    peer: &'a PeerKey,
}

impl Drop for ExchangeGuard<'_> {
    fn drop(&mut self) {
        let queued = self.ctx.avatar_exchanges.lock().unwrap().remove(self.peer);
        if queued == Some(true) {
            self.ctx
                .start_avatar_exchange(self.peer, AvatarExchange::Learned);
        }
    }
}
