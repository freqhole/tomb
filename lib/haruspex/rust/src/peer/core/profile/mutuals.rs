//! mutual friends on requests ("also knows fritzi") through the peer: the own mutuals key (synced
//! between own devices, sent to accepted friends only, made new on remove or block), the ticket on
//! outgoing requests and app knocks, asking friends about pending incoming requests, and answering
//! a friend's query. answers live in memory only; a restart may ask a friend once more.

use std::{
    collections::{HashMap, HashSet},
    sync::Mutex,
};

use serde_json::Value;
use tokio::sync::Mutex as AsyncMutex;

use crate::{
    friend::FriendStatus,
    identity::PeerKey,
    knock::{KnockDirection, KnockStatus},
    peer::Stream,
    protocol::kinds::mutuals::{MutualsMessage, MUTUALS_QUERY},
    social::{
        mutuals::{
            answer_items, batches, create_ticket, dummy_ticket, key_text, lookup_set, read_key,
            shuffled_slots, spend, MutualsCandidate, MutualsPending, MutualsTicket, MutualsWindow,
            DUMMY_TICKET_BYTES, MUTUALS_BATCH, MUTUALS_KEY_NAMESPACE, MUTUALS_TICKET_KEY,
        },
        FriendRequestStatus, SocialSnapshot, UnixMillis,
    },
};

use super::{
    super::{frame, Context, PeerError},
    friends, OWN_PROFILE_KIND,
};

const REPLY_TIMEOUT_MS: i64 = 5_000;
const MAX_REPLY_BYTES: usize = 1024;
const MAX_QUERY_BYTES: usize = 64 * 1024;
/// pending app knocks share the lookup set under ids no friend request can have.
const KNOCK_PREFIX: &str = "knock:";

#[derive(Default)]
struct Asked {
    friends: HashSet<PeerKey>,
    yes: HashSet<PeerKey>,
}

/// per core: the friends asked about each pending request and those who said yes, and the
/// items sent to and answered for each friend this hour.
#[derive(Default)]
pub(in crate::peer::core) struct MutualsState {
    asked: Mutex<HashMap<String, Asked>>,
    sent: Mutex<HashMap<PeerKey, MutualsWindow>>,
    answered: Mutex<HashMap<PeerKey, MutualsWindow>>,
    asking: Mutex<HashSet<PeerKey>>,
    key: AsyncMutex<()>,
}

fn now_ms(ctx: &Context) -> u64 {
    u64::try_from(ctx.options.clock.now().get()).unwrap_or_default()
}

fn accepted(snapshot: &SocialSnapshot, peer: &PeerKey) -> bool {
    snapshot.edges.iter().any(|edge| {
        edge.deleted_at.is_none()
            && edge.status == FriendStatus::Accepted
            && edge.peer_key.as_ref() == Some(peer)
    })
}

/// a friend's current mutuals key from their stored profile ext, if it is well formed.
fn friend_mutuals_key(ext: &Value) -> Option<[u8; 32]> {
    let entry = ext.get(MUTUALS_KEY_NAMESPACE)?.as_object()?;
    if entry.len() != 2 || entry.get("v").and_then(Value::as_u64) != Some(1) {
        return None;
    }
    read_key(entry.get("key")?.as_str()?)
}

/// the knock id a pending app knock is looked up under.
pub(in crate::peer::core) fn knock_lookup_id(knock: &uuid::Uuid) -> String {
    format!("{KNOCK_PREFIX}{knock}")
}

impl Context {
    /// the own mutuals key, made on first use and synced to the own devices.
    pub(in crate::peer::core) async fn own_mutuals_key(&self) -> Result<[u8; 32], PeerError> {
        if let Some(key) = self.stored_mutuals_key().await? {
            return Ok(key);
        }
        let _key = self.mutuals.key.lock().await;
        if let Some(key) = self.stored_mutuals_key().await? {
            return Ok(key);
        }
        self.write_mutuals_key().await
    }

    async fn stored_mutuals_key(&self) -> Result<Option<[u8; 32]>, PeerError> {
        Ok(self
            .own_record()
            .await?
            .mutuals_key
            .as_deref()
            .and_then(read_key))
    }

    async fn write_mutuals_key(&self) -> Result<[u8; 32], PeerError> {
        let mut key = [0; 32];
        rand::fill(&mut key);
        let mut tx = self.options.store.begin().await?;
        let mut own = self.read_own(tx.as_mut()).await?;
        own.mutuals_key = Some(key_text(&key));
        self.write_profile_record(tx.as_mut(), OWN_PROFILE_KIND, OWN_PROFILE_KIND, &own)
            .await?;
        tx.commit().await?;
        // the key may be made under the state lock, so the sibling capture runs after it.
        let weak = self.weak.clone();
        self.tasks.lock().unwrap().spawn_on(
            async move {
                let Some(ctx) = weak.upgrade() else { return };
                let state = ctx.state.lock().await;
                ctx.capture_local_change(&state).await;
            },
            &self.runtime,
        );
        Ok(key)
    }

    /// a new key after a remove or block: a former friend then holds only a dead one. the
    /// remaining friends hear of it at once.
    pub(in crate::peer::core) async fn renew_mutuals_key(&self) {
        if let Err(_error) = self.rotate_mutuals_key().await {
            tracing::warn!(
                code = "profile.mutuals_key_renewal_failed",
                "mutuals key renewal failed"
            );
        }
    }

    async fn rotate_mutuals_key(&self) -> Result<(), PeerError> {
        {
            let _key = self.mutuals.key.lock().await;
            self.write_mutuals_key().await?;
        }
        self.push_profile().await
    }

    /// the profile ext entry an accepted friend gets.
    pub(in crate::peer::core) async fn mutuals_key_ext(&self) -> Result<Value, PeerError> {
        Ok(serde_json::json!({ "v": 1, "key": key_text(&self.own_mutuals_key().await?) }))
    }

    /// a fresh lookup ticket for a request to `audience`.
    pub(in crate::peer::core) async fn mutuals_ticket(
        &self,
        audience: &PeerKey,
        exp: Option<u64>,
    ) -> Result<Value, PeerError> {
        let key = self.own_mutuals_key().await?;
        let nonce: [u8; 16] = rand::random();
        let ticket = create_ticket(
            &key,
            &nonce,
            audience,
            self.key(),
            now_ms(self),
            exp,
            |bytes| self.options.signer.sign(bytes),
        )?;
        Ok(serde_json::to_value(ticket)?)
    }

    /// a new friend gets the mutuals key now rather than at the next hello: our profile goes out,
    /// and with `device` we also ask for theirs (no revision equals "", so the request is made).
    pub(in crate::peer::core) fn greet_friend(&self, peer: &PeerKey, device: Option<&PeerKey>) {
        let peer = peer.clone();
        let device = device.cloned();
        let weak = self.weak.clone();
        self.tasks.lock().unwrap().spawn_on(
            async move {
                let Some(ctx) = weak.upgrade() else { return };
                let _changed = ctx.changed_on_return();
                match ctx.profile_greeting(&peer).await {
                    Ok(Some(message)) => match ctx.send(&peer, message).await {
                        Ok(()) => {}
                        Err(PeerError::Dial(error)) => {
                            tracing::debug!(%error, "profile greeting peer unavailable")
                        }
                        Err(error) => ctx.finding("profile_push_failed", error),
                    },
                    Ok(None) => {}
                    Err(error) => ctx.finding("profile_push_failed", error),
                }
                let Some(device) = device else { return };
                if !ctx.profile_fetches.lock().unwrap().insert(peer.clone()) {
                    return;
                }
                let result = ctx.fetch_profile(&peer, &device, "").await;
                ctx.profile_fetches.lock().unwrap().remove(&peer);
                if let Err(error) = result {
                    ctx.finding("profile_fetch_failed", error);
                }
            },
            &self.runtime,
        );
    }

    /// each pending request's friends who said they know the requester.
    pub(in crate::peer::core) fn mutual_friends(&self) -> HashMap<String, Vec<PeerKey>> {
        self.mutuals
            .asked
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, asked)| !asked.yes.is_empty())
            .map(|(id, asked)| (id.clone(), asked.yes.iter().cloned().collect()))
            .collect()
    }

    async fn known_snapshot(&self) -> Result<SocialSnapshot, PeerError> {
        let known: Vec<PeerKey> = self.state.lock().await.known.iter().cloned().collect();
        self.read(self.scope(known.iter())).await
    }

    async fn pending_lookups(
        &self,
        snapshot: &SocialSnapshot,
        now: u64,
    ) -> Result<Vec<MutualsPending>, PeerError> {
        let friend =
            |key: &PeerKey| friends(snapshot).any(|edge| edge.peer_key.as_ref() == Some(key));
        let mut pending: Vec<_> = snapshot
            .pending_requests
            .iter()
            .filter(|request| {
                request.envelope.deleted_at.is_none()
                    && request.body.status == FriendRequestStatus::Pending
                    && request.body.relayed_by.is_none()
                    && request
                        .body
                        .expires_at
                        .is_none_or(|at| u64::try_from(at.get()).is_ok_and(|at| at > now))
                    && !friend(&request.body.from.key)
            })
            .filter_map(|request| {
                Some(MutualsPending {
                    id: request.envelope.id.as_str().to_owned(),
                    from: request.body.from.key.clone(),
                    received_at: u64::try_from(request.body.received_at.get()).ok()?,
                    ticket: MutualsTicket::read(request.extra.get(MUTUALS_TICKET_KEY)?)?,
                })
            })
            .collect();
        // the authority looks up app knocks too, for the admin trust shown on its own devices.
        if self.options.admin_authority.is_some() {
            if let Some(store) = self.options.knock_store.as_deref() {
                for row in store.list_pending().await? {
                    if row.direction != KnockDirection::Inbound
                        || row.status != KnockStatus::Pending
                        || !row.app_qualified()
                    {
                        continue;
                    }
                    let Some(metadata) = row.metadata.as_ref() else {
                        continue;
                    };
                    let (Some(from), Some(ticket)) = (
                        metadata
                            .get("identity")
                            .and_then(Value::as_str)
                            .and_then(|key| PeerKey::parse(key).ok()),
                        metadata
                            .get(MUTUALS_TICKET_KEY)
                            .and_then(MutualsTicket::read),
                    ) else {
                        continue;
                    };
                    if from == *self.key() || friend(&from) {
                        continue;
                    }
                    pending.push(MutualsPending {
                        id: knock_lookup_id(&row.id),
                        from,
                        received_at: u64::try_from(row.created_at)
                            .unwrap_or_default()
                            .saturating_mul(1000),
                        ticket,
                    });
                }
            }
        }
        Ok(lookup_set(pending, now))
    }

    /// asks `only` (or every online friend) about each pending request it was not asked about
    /// yet, in 16-item queries padded with dummies, once per request; never the requester.
    pub(in crate::peer::core) fn ask_mutuals(&self, only: Option<&PeerKey>) {
        let only = only.cloned();
        let weak = self.weak.clone();
        self.tasks.lock().unwrap().spawn_on(
            async move {
                let Some(ctx) = weak.upgrade() else { return };
                if let Err(error) = ctx.ask_due(only).await {
                    tracing::debug!(%error, "mutuals lookup stopped");
                }
            },
            &self.runtime,
        );
    }

    async fn ask_due(&self, only: Option<PeerKey>) -> Result<(), PeerError> {
        let online = {
            let state = self.state.lock().await;
            if state.reachability == crate::social::Reachability::Nobody {
                return Ok(());
            }
            state.presence.online()
        };
        if self.network_stopped.is_cancelled() {
            return Ok(());
        }
        let snapshot = self.known_snapshot().await?;
        let now = now_ms(self);
        let pending = self.pending_lookups(&snapshot, now).await?;
        {
            let live: HashSet<_> = pending.iter().map(|request| &request.id).collect();
            self.mutuals
                .asked
                .lock()
                .unwrap()
                .retain(|id, _| live.contains(id));
        }
        if pending.is_empty() {
            return Ok(());
        }
        let asking: Vec<_> = snapshot
            .edges
            .iter()
            .filter(|edge| edge.deleted_at.is_none() && edge.status == FriendStatus::Accepted)
            .filter_map(|edge| edge.peer_key.clone())
            .filter(|peer| match &only {
                Some(only) => peer == only,
                None => online.contains(peer),
            })
            .collect();
        for friend in asking {
            let due: Vec<_> = {
                let asked = self.mutuals.asked.lock().unwrap();
                pending
                    .iter()
                    .filter(|request| {
                        request.from != friend
                            && !asked
                                .get(&request.id)
                                .is_some_and(|asked| asked.friends.contains(&friend))
                    })
                    .cloned()
                    .collect()
            };
            if due.is_empty() || !self.mutuals.asking.lock().unwrap().insert(friend.clone()) {
                continue;
            }
            let weak = self.weak.clone();
            self.tasks.lock().unwrap().spawn_on(
                async move {
                    let Some(ctx) = weak.upgrade() else { return };
                    if let Err(error) = ctx.ask(&friend, &due).await {
                        tracing::debug!(%error, "mutuals query failed");
                    }
                    ctx.mutuals.asking.lock().unwrap().remove(&friend);
                },
                &self.runtime,
            );
        }
        Ok(())
    }

    async fn ask(&self, friend: &PeerKey, due: &[MutualsPending]) -> Result<(), PeerError> {
        let now = now_ms(self);
        let made = batches(
            due,
            |_| {
                let mut bytes = [0; DUMMY_TICKET_BYTES];
                rand::fill(&mut bytes[..]);
                dummy_ticket(&bytes, now)
            },
            |_| shuffled_slots(&rand::random::<[u32; MUTUALS_BATCH]>()),
        );
        for batch in made {
            let previous = self.mutuals.sent.lock().unwrap().get(friend).copied();
            let (allowed, window) = spend(previous, now);
            // past the friend's hourly budget the rest waits for a later connect.
            if !allowed {
                return Ok(());
            }
            let Ok((device, stream)) = self.dial_identity_device(friend).await else {
                return Ok(());
            };
            self.mutuals
                .sent
                .lock()
                .unwrap()
                .insert(friend.clone(), window);
            {
                let mut asked = self.mutuals.asked.lock().unwrap();
                for id in batch.requests.iter().flatten() {
                    asked
                        .entry(id.clone())
                        .or_default()
                        .friends
                        .insert(friend.clone());
                }
            }
            let query = MutualsMessage::Query {
                v: 1,
                request_id: self.options.ids.next("mutuals"),
                items: batch.items,
            };
            let Some(known) = self.exchange_mutuals(&device, stream, query).await else {
                continue;
            };
            if !accepted(&self.read(self.scope([friend])).await?, friend) {
                continue;
            }
            let mut changed = false;
            {
                let mut asked = self.mutuals.asked.lock().unwrap();
                for (yes, id) in known.iter().zip(&batch.requests) {
                    if let (true, Some(id)) = (yes, id) {
                        if let Some(entry) = asked.get_mut(id) {
                            changed |= entry.yes.insert(friend.clone());
                        }
                    }
                }
            }
            if changed {
                self.changed();
            }
        }
        Ok(())
    }

    async fn exchange_mutuals(
        &self,
        device: &PeerKey,
        stream: Box<dyn Stream>,
        query: MutualsMessage,
    ) -> Option<Vec<bool>> {
        let request_id = query.request_id().to_owned();
        let frame = frame::encode_mutuals(query).ok()?;
        let deadline = UnixMillis::new(self.options.clock.now().get() + REPLY_TIMEOUT_MS).ok()?;
        let (expire, expired) = tokio::sync::oneshot::channel();
        let timer = self.options.clock.schedule(
            deadline,
            Box::new(move || {
                let _ = expire.send(());
            }),
        );
        let result = tokio::select! {
            biased;
            _ = self.network_stopped.cancelled() => None,
            _ = expired => None,
            reply = async {
                stream.send(frame).await.ok()?;
                let bytes = stream.next_frame().await.ok()??;
                if bytes.len() > MAX_REPLY_BYTES || !self.budget_frame(device, &bytes).await {
                    return None;
                }
                match frame::decode_wire(&bytes).ok()? {
                    frame::WireMessage::Mutuals(Some(MutualsMessage::Reply {
                        request_id: id,
                        known,
                        ..
                    })) if id == request_id => Some(known),
                    _ => None,
                }
            } => reply,
        };
        timer.cancel();
        stream.close();
        result
    }

    /// answers a first-frame query from `asker`'s live device; returns whether it was answered.
    pub(in crate::peer::core) async fn answer_mutuals(
        &self,
        asker: &PeerKey,
        size: usize,
        message: MutualsMessage,
        stream: &dyn Stream,
    ) -> Result<bool, PeerError> {
        let MutualsMessage::Query {
            request_id, items, ..
        } = message
        else {
            return Ok(false);
        };
        if asker == self.key()
            || size > MAX_QUERY_BYTES
            || self
                .refuses_version(asker, MUTUALS_QUERY, stream, true)
                .await
        {
            return Ok(false);
        }
        let snapshot = self.known_snapshot().await?;
        if !accepted(&snapshot, asker) {
            return Ok(false);
        }
        let now = now_ms(self);
        let allowed = {
            let mut answered = self.mutuals.answered.lock().unwrap();
            let (allowed, window) = spend(answered.get(asker).copied(), now);
            answered.insert(asker.clone(), window);
            allowed
        };
        let known = if allowed {
            let candidates = self.mutuals_candidates(&snapshot, asker).await?;
            answer_items(asker, &items, &candidates, now)
        } else {
            vec![false; MUTUALS_BATCH]
        };
        let reply = MutualsMessage::Reply {
            v: 1,
            request_id,
            known,
        };
        stream.send(frame::encode_mutuals(reply)?).await?;
        Ok(true)
    }

    async fn mutuals_candidates(
        &self,
        snapshot: &SocialSnapshot,
        asker: &PeerKey,
    ) -> Result<Vec<MutualsCandidate>, PeerError> {
        let mut candidates = Vec::new();
        for (identity, ext) in self.friend_rows(super::FRIEND_EXT, snapshot).await? {
            if &identity == asker || !accepted(snapshot, &identity) {
                continue;
            }
            if let Some(key) = friend_mutuals_key(&ext) {
                candidates.push(MutualsCandidate {
                    devices: self.active_devices(&identity).await?,
                    identity,
                    key,
                });
            }
        }
        Ok(candidates)
    }

    /// the friends who said they know the requester behind a pending request, by display name
    /// (alias, else card name, else key), sorted.
    pub(in crate::peer::core) fn mutual_names(
        snapshot: &SocialSnapshot,
        friends: &[PeerKey],
    ) -> Vec<String> {
        let mut names: Vec<String> = friends
            .iter()
            .map(|key| {
                let edge = snapshot
                    .edges
                    .iter()
                    .find(|edge| edge.deleted_at.is_none() && edge.peer_key.as_ref() == Some(key));
                edge.and_then(|edge| edge.alias.as_deref())
                    .map(str::trim)
                    .filter(|name| !name.is_empty())
                    .or_else(|| {
                        edge.and_then(|edge| edge.card.as_ref())
                            .map(|card| card.name.trim())
                            .filter(|name| !name.is_empty())
                    })
                    .map_or_else(|| key.canonical_text().unwrap_or_default(), str::to_owned)
            })
            .collect();
        names.sort();
        names
    }

    /// the friends who said they know an app knock's requester.
    pub(in crate::peer::core) async fn knock_mutual_names(
        &self,
        knock: &uuid::Uuid,
    ) -> Result<Vec<String>, PeerError> {
        let Some(friends) = self.mutual_friends().remove(&knock_lookup_id(knock)) else {
            return Ok(Vec::new());
        };
        Ok(Self::mutual_names(&self.known_snapshot().await?, &friends))
    }
}
