use std::collections::HashMap;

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
    super::{frame, groups, relay, Context, PeerError, State},
    friends,
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct AvatarView {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub avatar_pending: bool,
}

#[derive(Clone, Copy)]
pub(in crate::peer::core) enum AvatarExchange {
    Arrival,
    Learned,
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
        state: &State,
    ) -> Result<(), PeerError> {
        let snapshot = self.read(self.scope(state.known.iter())).await?;
        let store = &self.options.avatar_store;
        let keys = store.keys().await?;
        if !keys.is_empty() {
            let own = self.own_contact().await?.avatar;
            let groups = groups::pictures(self, None).await?;
            for hash in keys {
                if own.as_deref() != Some(&hash)
                    && !groups.contains(&hash)
                    && !friends(&snapshot).any(|edge| {
                        edge.card.as_ref().and_then(|card| card.avatar.as_deref()) == Some(&hash)
                    })
                {
                    store.delete(&hash).await?;
                }
            }
        }
        Ok(())
    }

    pub(in crate::peer::core) async fn avatar_views(
        &self,
        snapshot: &SocialSnapshot,
        own: &ContactProfile,
    ) -> Result<HashMap<PeerKey, AvatarView>, PeerError> {
        let mut out = HashMap::new();
        let refs = friends(snapshot)
            .filter_map(|edge| {
                Some((
                    edge.peer_key.as_ref()?,
                    edge.card.as_ref()?.avatar.as_deref()?,
                ))
            })
            .chain(own.avatar.as_deref().map(|hash| (self.key(), hash)));
        for (peer, value) in refs {
            if let Some(hash) = reference(Some(value)) {
                let avatar = self.options.avatar_store.get(&hash).await?;
                out.insert(
                    peer.clone(),
                    AvatarView {
                        avatar_pending: avatar.is_none(),
                        avatar,
                    },
                );
            }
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
        self.require_sync_peer(device).await?;
        let Ok(stream) = self.options.transport.dial(device).await else {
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
    ) -> Result<Option<String>, PeerError> {
        let hash = reference(value);
        if value.is_some() && hash.is_none() {
            self.finding(
                "avatar_invalid",
                "an invalid avatar advertisement was dropped",
            );
            return Ok(None);
        }
        let state = self.state.lock().await;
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
            self.sweep_avatars(&state).await?;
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
                    if let Err(error) = ctx.exchange_avatar(&peer, mode).await {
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
        capabilities: &crate::protocol::Capabilities,
        hash: Option<String>,
    ) {
        if !agrees(&capabilities.features) {
            return;
        }
        let peer = peer.clone();
        let ctx = self.weak.clone();
        self.tasks.lock().unwrap().spawn_on(
            async move {
                let Some(ctx) = ctx.upgrade() else { return };
                let _changed = ctx.changed_on_return();
                match ctx.learn_avatar(&peer, hash.as_deref()).await {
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
            if !self.avatar_exchanges.lock().unwrap().insert(peer.clone()) {
                return Ok(());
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
        let announce = match mode {
            AvatarExchange::Arrival => offered.is_some(),
            AvatarExchange::Learned => false,
            AvatarExchange::Publish => true,
        };
        if !announce && !self.missing_avatar(peer, wanted.as_deref()).await? {
            return Ok(());
        }
        let stream = match self.dial_identity(peer).await {
            Ok(stream) => stream,
            Err(error) => {
                tracing::debug!(%error, "avatar exchange peer unavailable");
                return Ok(());
            }
        };
        let result = self
            .within_exchange_deadline(self.exchange_avatar_on(peer, stream.as_ref(), offered))
            .await;
        stream.close();
        result
    }

    /// runs one exchange for at most ten seconds; running out of time is not an error.
    async fn within_exchange_deadline(
        &self,
        work: impl std::future::Future<Output = Result<(), PeerError>>,
    ) -> Result<(), PeerError> {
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
            _ = timeout => Ok(()),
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
            let Ok(stream) = self.dial_identity(owner).await else {
                return Ok(());
            };
            let result = self
                .within_exchange_deadline(self.fetch_group_picture(owner, stream.as_ref(), &hash))
                .await;
            stream.close();
            result?;
        }
        Ok(())
    }

    async fn fetch_group_picture(
        &self,
        owner: &PeerKey,
        stream: &dyn Stream,
        wanted: &str,
    ) -> Result<(), PeerError> {
        if self.greet(owner, stream, None).await?.is_none() {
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

    /// greets `peer` and answers what its hello-ok advertises, or `None` when it does not agree on avatars.
    async fn greet(
        &self,
        peer: &PeerKey,
        stream: &dyn Stream,
        offered: Option<String>,
    ) -> Result<Option<Option<String>>, PeerError> {
        let hello = CoreMessage::Hello {
            v: 1,
            node_id: self
                .key()
                .canonical_text()
                .map_err(|_| PeerError::Invalid("invalid local key"))?,
            username: None,
            avatar_blob_id: offered,
            capabilities: relay::local_capabilities(self),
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
        Ok(agrees(&capabilities.features).then_some(avatar_blob_id))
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
            Some(Some(data)) => self.options.avatar_store.put(wanted, &data).await?,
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
        stream: &dyn Stream,
        offered: Option<String>,
    ) -> Result<(), PeerError> {
        let Some(advertised) = self.greet(peer, stream, offered).await? else {
            return Ok(());
        };
        let wanted = self.learn_avatar(peer, advertised.as_deref()).await?;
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
        self.ctx.avatar_exchanges.lock().unwrap().remove(self.peer);
    }
}
