//! the `SealPort` over the real seal manager: one device's `Seal`, its state kept in a
//! `SealStore` before anything it produced leaves. an item on the wire is a small binary frame
//! around the manager's own envelope bytes, which only another manager can open.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use async_trait::async_trait;
use tokio::sync::Mutex;

use crate::{
    identity::PeerKey,
    seal::{
        AckResult, AllowedDevices, Ask, Audience, DeviceSeed, Effects, HeldItem, OutItem, Seal,
        SealOptions, SealRng, SealStore, SendOptions, TicketBundle, Via,
    },
    social::UnixMillis,
};

use super::{
    CarrierReceipt, ChatCarrierEnvelope, Ciphertext, OpenedChat, OpenedItem, SealOutput, SealPort,
    SealedState, SealedThread,
};

const FRAME_V1: u8 = 1;

struct Inner {
    seal: Seal,
    allowed: AllowedDevices,
    /// the resync threads (R5) last offered to each device, in memory only: a restart offers
    /// them once more.
    offered: BTreeMap<String, BTreeSet<String>>,
}

/// a `SealPort` backed by the seal manager, persisting through a `SealStore`.
pub struct ManagedSeal {
    inner: Mutex<Inner>,
    store: Arc<dyn SealStore>,
    me: DeviceSeed,
    options: SealOptions,
    rng: SealRng,
    device: String,
}

fn millis(now: UnixMillis) -> u64 {
    u64::try_from(now.get()).unwrap_or_default()
}

/// the identity text the manager names a person by.
fn identity_text(key: &PeerKey) -> Result<String, String> {
    key.canonical_text().map_err(|error| error.to_string())
}

fn put_frame(out: &mut Vec<u8>, text: &str) -> Option<()> {
    out.extend_from_slice(&u16::try_from(text.len()).ok()?.to_be_bytes());
    out.extend_from_slice(text.as_bytes());
    Some(())
}

/// `[1][kind][suite][target][slot or empty]` then the payload; each text is a u16 length and
/// its bytes, an absent slot is the byte 0 where a present one is 1 then the text.
fn frame(
    kind: &str,
    suite: &str,
    target: &str,
    slot: Option<&str>,
    payload: &[u8],
) -> Option<Vec<u8>> {
    let mut out = vec![FRAME_V1];
    put_frame(&mut out, kind)?;
    put_frame(&mut out, suite)?;
    put_frame(&mut out, target)?;
    match slot {
        Some(slot) => {
            out.push(1);
            put_frame(&mut out, slot)?;
        }
        None => out.push(0),
    }
    out.extend_from_slice(payload);
    Some(out)
}

fn take_text(bytes: &mut &[u8]) -> Option<String> {
    let (len, rest) = bytes.split_first_chunk::<2>()?;
    let len = usize::from(u16::from_be_bytes(*len));
    let (text, rest) = (rest.get(..len)?, rest.get(len..)?);
    *bytes = rest;
    String::from_utf8(text.to_vec()).ok()
}

/// an item that came over the wire, for this device (`target`), as the seal port takes it.
pub(crate) fn wire_item(
    kind: &str,
    suite: &str,
    target: &str,
    slot: Option<&str>,
    payload: &[u8],
) -> Option<Ciphertext> {
    frame(kind, suite, target, slot, payload).map(Ciphertext::from_sealed)
}

/// the item a frame carries; its id is the relay item id of the same kind and payload.
pub(crate) fn unframe(sealed: &[u8], now: u64) -> Option<HeldItem> {
    let (&version, mut rest) = sealed.split_first()?;
    if version != FRAME_V1 {
        return None;
    }
    let kind = take_text(&mut rest)?;
    let suite = take_text(&mut rest)?;
    let target = take_text(&mut rest)?;
    let (&has_slot, after) = rest.split_first()?;
    rest = after;
    let slot = match has_slot {
        0 => None,
        1 => Some(take_text(&mut rest)?),
        _ => return None,
    };
    let mut hasher = blake3::Hasher::new();
    hasher.update(kind.as_bytes());
    hasher.update(&[0]);
    hasher.update(rest);
    Some(HeldItem {
        id: hasher.finalize().to_hex().to_string(),
        kind,
        suite,
        target,
        slot,
        payload: rest.to_vec(),
        received_at: now,
        via: Via::Direct,
    })
}

impl ManagedSeal {
    /// the device's seal, its state loaded from `store` when there is one.
    pub async fn open(
        store: Arc<dyn SealStore>,
        me: DeviceSeed,
        options: SealOptions,
        rng: SealRng,
    ) -> Result<Self, String> {
        let build = |state| {
            Seal::new(state, me.clone(), options.clone(), rng).map_err(|error| error.to_string())
        };
        let fresh = build(None)?;
        let device = fresh.device_ref().device.clone();
        let state = store
            .load(&device)
            .await
            .map_err(|error| error.to_string())?;
        let seal = match state {
            Some(state) => build(Some(state))?,
            None => fresh,
        };
        // this device is always allowed; the rest of its identity's devices come with `learn`.
        let allowed = AllowedDevices([(me.identity.clone(), [device.clone()].into())].into());
        Ok(Self {
            inner: Mutex::new(Inner {
                seal,
                allowed,
                offered: BTreeMap::new(),
            }),
            store,
            me,
            options,
            rng,
            device,
        })
    }

    /// the device key the manager names this device by.
    pub fn device(&self) -> &str {
        &self.device
    }

    /// keeps the new state before the effects are used; on a failed write the manager is put
    /// back to the stored state and nothing it produced is handed out.
    async fn persist(
        &self,
        inner: &mut Inner,
        effects: Effects,
        now: u64,
    ) -> Result<Effects, String> {
        let Some(state) = effects.state.as_ref() else {
            return Ok(effects);
        };
        if let Err(error) = self.store.save(&self.device, state, now).await {
            if let Ok(Some(stored)) = self.store.load(&self.device).await {
                if let Ok(seal) = Seal::new(
                    Some(stored),
                    self.me.clone(),
                    self.options.clone(),
                    self.rng,
                ) {
                    inner.seal = seal;
                }
            }
            return Err(format!("state_write_failed: {error}"));
        }
        Ok(effects)
    }

    fn envelopes(inner: &Inner, puts: Vec<OutItem>) -> Vec<ChatCarrierEnvelope> {
        puts.into_iter()
            .filter(|put| matches!(put.gate, crate::seal::Gate::None))
            .filter_map(|put| {
                let identity = inner
                    .allowed
                    .0
                    .iter()
                    .find(|(_, devices)| devices.contains(&put.target))
                    .and_then(|(identity, _)| PeerKey::parse(identity).ok())?;
                let sealed = frame(
                    &put.kind,
                    &put.suite,
                    &put.target,
                    put.slot.as_deref(),
                    &put.payload,
                )?;
                Some(ChatCarrierEnvelope::new(
                    identity,
                    put.target,
                    put.out,
                    Ciphertext::from_sealed(sealed),
                ))
            })
            .collect()
    }

    /// the chats a call delivered, each in the pair its thread is with.
    fn chats(inner: &Inner, deliver: Vec<crate::seal::Delivery>) -> Vec<OpenedChat> {
        deliver
            .into_iter()
            .filter_map(|delivery| {
                let Some(peer) = inner.seal.thread_peer(&delivery.thread) else {
                    tracing::warn!(
                        code = "chat.audience_missing",
                        "opened chat has no sealed audience"
                    );
                    return None;
                };
                Some(OpenedChat::new(
                    PeerKey::parse(&delivery.sender.identity).ok()?,
                    PeerKey::parse(peer).ok()?,
                    delivery.content_type,
                    delivery.body,
                ))
            })
            .collect()
    }

    /// runs one manager call, keeps its state, and answers its puts and chats (none, and no
    /// effects, on a failed write).
    async fn step(&self, now: u64, call: impl FnOnce(&mut Inner) -> Effects) -> Step {
        let mut inner = self.inner.lock().await;
        let effects = call(&mut inner);
        match self.persist(&mut inner, effects, now).await {
            Ok(mut effects) => Step {
                output: SealOutput::new(
                    Self::chats(&inner, std::mem::take(&mut effects.deliver)),
                    Self::envelopes(&inner, std::mem::take(&mut effects.put)),
                ),
                effects: Some(effects),
            },
            Err(_) => Step::default(),
        }
    }
}

/// what one manager call gave: its output and, when its state was stored, the rest of its effects.
#[derive(Default)]
struct Step {
    output: SealOutput,
    effects: Option<Effects>,
}

impl Step {
    fn taken(&self, id: &str) -> bool {
        self.effects
            .as_ref()
            .is_some_and(|effects| effects.taken.iter().any(|taken| taken == id))
    }
}

fn texts(keys: &[PeerKey]) -> BTreeSet<String> {
    keys.iter()
        .filter_map(|key| key.canonical_text().ok())
        .collect()
}

fn errors(effects: &Effects) -> String {
    effects
        .errors
        .iter()
        .map(|error| error.code())
        .collect::<Vec<_>>()
        .join(", ")
}

#[async_trait]
impl SealPort for ManagedSeal {
    async fn seal(
        &self,
        to: &PeerKey,
        content_type: &str,
        body: &[u8],
        now: UnixMillis,
    ) -> Result<Vec<ChatCarrierEnvelope>, String> {
        let now = millis(now);
        let audience = Audience::Person(identity_text(to)?);
        let mut inner = self.inner.lock().await;
        let effects = inner
            .seal
            .send(audience, content_type, body, SendOptions::default(), now);
        let effects = self.persist(&mut inner, effects, now).await?;
        if effects.put.is_empty() && !effects.errors.is_empty() {
            return Err(errors(&effects));
        }
        Ok(Self::envelopes(&inner, effects.put))
    }

    async fn acked(
        &self,
        out: u64,
        receipt: Result<CarrierReceipt, String>,
        now: UnixMillis,
    ) -> Vec<ChatCarrierEnvelope> {
        let result = match receipt {
            Ok(CarrierReceipt::Delivered) => AckResult::Delivered,
            Ok(CarrierReceipt::Held(_)) => AckResult::Stored,
            Err(_) => AckResult::Failed,
        };
        let now = millis(now);
        self.step(now, |inner| inner.seal.on_ack(out, result, now))
            .await
            .output
            .carry
    }

    async fn open(&self, sealed: &Ciphertext, now: UnixMillis) -> OpenedItem {
        let now = millis(now);
        // assumption (CHAT): every item counts as direct; a relayed commit is not held for the
        // settle window until the frame says how it came.
        let Some(item) = unframe(sealed.as_bytes(), now) else {
            return OpenedItem::default();
        };
        let id = item.id.clone();
        let receive = |item: HeldItem| {
            self.step(now, move |inner| {
                let allowed = inner.allowed.clone();
                inner.seal.on_items(vec![item], &allowed, now)
            })
        };
        let first = receive(item.clone()).await;
        if first.effects.is_none() {
            tracing::warn!(
                code = "chat.seal_persist_failed",
                "could not persist opened chat seal state"
            );
        }
        if first.effects.is_none() || first.taken(&id) {
            let taken = first.effects.is_some();
            return OpenedItem {
                chats: first.output.chats,
                carry: first.output.carry,
                taken,
            };
        }
        // an item kept to open later is taken too, now that its keeping is stored. the manager
        // answers an item it saw before as taken unless it still keeps it (one it refused stays
        // the relay's).
        let again = receive(item).await;
        let taken = again.effects.is_some() && !again.taken(&id);
        let mut chats = first.output.chats;
        chats.extend(again.output.chats);
        let mut carry = first.output.carry;
        carry.extend(again.output.carry);
        OpenedItem {
            chats,
            carry,
            taken,
        }
    }

    async fn offer(&self, to: &PeerKey, now: UnixMillis) -> Vec<serde_json::Value> {
        let now = millis(now);
        let Ok(to) = to.canonical_text() else {
            return Vec::new();
        };
        self.step(now, |inner| inner.seal.tick(now)).await;
        let issued = self.step(now, |inner| inner.seal.issue(&to, now)).await;
        let mut inner = self.inner.lock().await;
        // the bundle for `to` leaves only once the state that issued it is stored; otherwise the
        // shared bundle (the last resort) goes alone
        let bundle = issued
            .effects
            .into_iter()
            .flat_map(|effects| effects.ask)
            .find_map(|ask| match ask {
                Ask::Publish { bundle } => Some(bundle),
                _ => None,
            })
            .unwrap_or_else(|| inner.seal.bundle(now));
        inner
            .offered
            .insert(to, bundle.resync.iter().cloned().collect());
        serde_json::to_value(bundle).into_iter().collect()
    }

    async fn learn(
        &self,
        identity: &PeerKey,
        devices: &[PeerKey],
        bundles: Vec<serde_json::Value>,
        now: UnixMillis,
    ) -> SealOutput {
        let now = millis(now);
        let Ok(identity) = identity_text(identity) else {
            return SealOutput::default();
        };
        let mut devices = texts(devices);
        if identity == self.me.identity {
            devices.insert(self.device.clone());
        }
        let mut output = self
            .step(now, |inner| {
                inner.allowed.0.insert(identity.clone(), devices.clone());
                inner.seal.on_devices(&identity, &devices, now)
            })
            .await
            .output;
        for bundle in bundles {
            let Ok(bundle) = serde_json::from_value::<TicketBundle>(bundle) else {
                continue;
            };
            let more = self
                .step(now, |inner| {
                    let allowed = inner.allowed.clone();
                    inner.seal.on_tickets(bundle, &allowed, now)
                })
                .await
                .output;
            output.chats.extend(more.chats);
            output.carry.extend(more.carry);
        }
        output
    }

    async fn lacking(&self, devices: &[PeerKey]) -> Vec<PeerKey> {
        let inner = self.inner.lock().await;
        let view = inner.seal.snapshot();
        // a thread this device asks to be added to again goes to every device once, through
        // the usual exchange (R5); a device that holds no tickets is traded with as before
        let resync: BTreeSet<String> = inner.seal.bundle(0).resync.into_iter().collect();
        devices
            .iter()
            .filter(|device| {
                let Ok(text) = device.canonical_text() else {
                    return false;
                };
                let held = view.tickets.get(&text).copied().unwrap_or_default();
                let unoffered = !resync.is_empty() && inner.offered.get(&text) != Some(&resync);
                held == 0 || unoffered
            })
            .cloned()
            .collect()
    }

    async fn tick(&self, now: UnixMillis) -> SealOutput {
        let now = millis(now);
        self.step(now, |inner| inner.seal.tick(now)).await.output
    }

    async fn stored_bytes(&self) -> Result<Option<u64>, String> {
        let state = self
            .store
            .load(&self.device)
            .await
            .map_err(|error| error.to_string())?;
        Ok(Some(state.map_or(0, |state| state.len() as u64)))
    }

    async fn threads(&self) -> Vec<SealedThread> {
        let inner = self.inner.lock().await;
        let view = inner.seal.snapshot();
        let identities: std::collections::BTreeSet<_> = inner
            .allowed
            .0
            .keys()
            .chain(view.threads.iter().map(|thread| &thread.peer))
            .filter(|identity| **identity != view.me.identity)
            .cloned()
            .collect();
        identities
            .into_iter()
            .filter_map(|identity| {
                let devices_allowed = inner.allowed.0.get(&identity).cloned().unwrap_or_default();
                let thread = view
                    .threads
                    .iter()
                    .find(|thread| thread.peer == identity && thread.primary && !thread.archived);
                let archived = view
                    .threads
                    .iter()
                    .any(|thread| thread.peer == identity && thread.archived);
                let ticketed = devices_allowed
                    .iter()
                    .any(|device| view.tickets.get(device).copied().unwrap_or_default() > 0);
                let (state, devices, suite) = match thread {
                    Some(thread)
                        if !matches!(
                            crate::seal::suite::lookup(&thread.suite),
                            Ok(suite) if suite.status != crate::seal::suite::SuiteStatus::Retired
                        ) =>
                    {
                        (
                            SealedState::UnsupportedSuite,
                            thread
                                .members
                                .iter()
                                .filter(|member| member.identity == identity)
                                .map(|member| member.device.clone())
                                .collect(),
                            thread.suite.clone(),
                        )
                    }
                    Some(thread) => (
                        if thread.behind {
                            SealedState::CatchingUp
                        } else {
                            SealedState::Ready
                        },
                        thread
                            .members
                            .iter()
                            .filter(|member| member.identity == identity)
                            .map(|member| member.device.clone())
                            .collect(),
                        thread.suite.clone(),
                    ),
                    None if archived => (
                        SealedState::Removed,
                        Vec::new(),
                        view.threads
                            .iter()
                            .find(|thread| thread.peer == identity && thread.archived)
                            .map_or_else(
                                || self.options.current_suite.clone(),
                                |thread| thread.suite.clone(),
                            ),
                    ),
                    None => (
                        if ticketed {
                            SealedState::Ready
                        } else {
                            SealedState::WaitingForDevice
                        },
                        Vec::new(),
                        self.options.current_suite.clone(),
                    ),
                };
                Some(SealedThread {
                    peer: PeerKey::parse(&identity).ok()?,
                    state,
                    devices,
                    classical_only: suite != self.options.current_suite,
                    suite,
                })
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use sha2::{Digest, Sha256};

    use super::*;
    use crate::{
        identity::Ed25519Signer,
        seal::{MemorySealStore, SealStore},
    };

    use super::super::CHAT_CONTENT_TYPE;

    struct Linked {
        now: UnixMillis,
        sluggo: PeerKey,
        laptop: ManagedSeal,
        phone: ManagedSeal,
        welcome: Ciphertext,
        message: Ciphertext,
    }

    fn identity(name: &str) -> PeerKey {
        let seed: [u8; 32] = Sha256::digest(format!("identity:{name}")).into();
        Ed25519Signer::from_seed(&seed).key().clone()
    }

    fn device(seal: &ManagedSeal) -> PeerKey {
        PeerKey::parse(seal.device()).unwrap()
    }

    fn texts(chats: &[OpenedChat]) -> Vec<String> {
        chats
            .iter()
            .map(|chat| String::from_utf8(chat.body.clone()).unwrap())
            .collect()
    }

    async fn managed(name: &str, identity: &PeerKey) -> ManagedSeal {
        let options: SealOptions = serde_json::from_value(serde_json::json!({
            "current_suite": "mls-1",
            "tickets": { "suites": ["mls-1"], "per_suite": 2, "last_resort": 1, "refill_below": 1 },
        }))
        .unwrap();
        let store: Arc<dyn SealStore> = Arc::new(MemorySealStore::default());
        let me = DeviceSeed {
            seed: Sha256::digest(format!("ack:{name}")).into(),
            identity: identity.canonical_text().unwrap(),
        };
        let rng = SealRng::Seeded(Sha256::digest(format!("rng:{name}")).into());
        ManagedSeal::open(store, me, options, rng).await.unwrap()
    }

    /// nancy's device seals "hi" to sluggo's laptop and linked phone; answers the phone's welcome
    /// and message.
    async fn linked(phone_knows_laptop: bool) -> Linked {
        let now = UnixMillis::new(1_000).unwrap();
        let (nancy, sluggo) = (identity("nancy"), identity("sluggo"));
        let writer = managed("nancy", &nancy).await;
        let laptop = managed("laptop", &sluggo).await;
        let phone = managed("phone", &sluggo).await;
        let mut bundles = laptop.offer(&device(&writer), now).await;
        bundles.extend(phone.offer(&device(&writer), now).await);
        writer
            .learn(&sluggo, &[device(&laptop), device(&phone)], bundles, now)
            .await;
        phone
            .learn(&nancy, &[device(&writer)], Vec::new(), now)
            .await;
        if phone_knows_laptop {
            phone
                .learn(&sluggo, &[device(&laptop)], Vec::new(), now)
                .await;
        }
        let mut items = writer
            .seal(&sluggo, CHAT_CONTENT_TYPE, b"hi", now)
            .await
            .unwrap();
        let mut index = 0;
        while index < items.len() {
            let more = writer
                .acked(items[index].out, Ok(CarrierReceipt::Delivered), now)
                .await;
            items.extend(more);
            index += 1;
        }
        let mut sealed = items
            .into_iter()
            .filter(|item| item.device == phone.device())
            .map(|item| item.sealed);
        let welcome = sealed.next().unwrap();
        let message = sealed.next().unwrap();
        Linked {
            now,
            sluggo,
            laptop,
            phone,
            welcome,
            message,
        }
    }

    #[tokio::test]
    async fn takes_an_item_kept_before_the_welcome_and_opens_it_once() {
        let linked = linked(true).await;
        let (phone, now) = (&linked.phone, linked.now);
        let early = phone.open(&linked.message, now).await;
        assert!(early.chats.is_empty() && early.taken);
        let joined = phone.open(&linked.welcome, now).await;
        assert_eq!(texts(&joined.chats), ["hi"]);
        assert!(joined.taken);
        let again = phone.open(&linked.message, now).await;
        assert!(again.chats.is_empty() && again.taken);
    }

    #[tokio::test]
    async fn takes_items_before_it_knows_its_sibling_and_opens_them_on_learn() {
        let linked = linked(false).await;
        let (phone, now) = (&linked.phone, linked.now);
        for item in [&linked.message, &linked.welcome] {
            let opened = phone.open(item, now).await;
            assert!(opened.chats.is_empty() && opened.taken);
        }
        let learned = phone
            .learn(&linked.sluggo, &[device(&linked.laptop)], Vec::new(), now)
            .await;
        assert_eq!(texts(&learned.chats), ["hi"]);
        for item in [&linked.welcome, &linked.message] {
            let opened = phone.open(item, now).await;
            assert!(opened.chats.is_empty() && opened.taken);
        }
    }
}
