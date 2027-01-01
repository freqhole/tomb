//! chat scenario commands: `seedChat` writes local history straight into the store (never a
//! transport), `sendMessage` and `openChat` answer `unavailable` without a seal, and `markRead`
//! and `pageMessages` drive the read side. the view reports threads and the last page.
//!
//! a sealed world (`build_sealed_peer_world`) gives every peer the real seal manager over a memory
//! store; tickets and sealed items move over the peers' own wire (direct, or a relay when the
//! friend is away). the view then adds the chat events seen, each friend's sealed thread, and
//! `wire`: how many sealed items crossed and whether any sent text was readable in any frame
//! (it never may be).

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex as SyncMutex},
};

use serde_json::{json, Value};

use crate::{
    identity::PeerKey,
    peer::{
        chat_id, pair_thread, write_chat_history, ChatCursor, ChatError, ChatMessageStatus,
        ChatSendInput, PeerChatOptions, PeerChatSnapshot, PeerCore, StoredChatMessage,
        ThreadRecord,
    },
    social::OrderedPage,
    testing::peer::{cast_key, loopback::Tap, CastName, Fields, LoopbackNetwork},
};

use super::{display, limit_refusal, match_refusal, name_of, CoreScenarioPeer};

const COMMANDS: &[&str] = &[
    "seedChat",
    "sendMessage",
    "reactMessage",
    "sendSealed",
    "upgradeChat",
    "openChat",
    "markRead",
    "pageMessages",
    "setChatContext",
    "muteChat",
];

pub(super) fn is_chat_command(command: &str) -> bool {
    COMMANDS.contains(&command)
}

/// what the sealed chat of one world shares: the events each peer saw, every frame the network
/// moved, and every text a peer sent.
pub(super) struct ChatWorld {
    tap: Option<Tap>,
    events: SyncMutex<HashMap<PeerKey, Vec<Value>>>,
    alerts: SyncMutex<HashMap<PeerKey, (usize, usize)>>,
    texts: SyncMutex<Vec<String>>,
}

impl ChatWorld {
    pub(super) fn new(network: &LoopbackNetwork, sealed: bool) -> Self {
        Self {
            tap: sealed.then(|| network.tap()),
            events: SyncMutex::default(),
            alerts: SyncMutex::default(),
            texts: SyncMutex::default(),
        }
    }

    /// a peer just opened: its chat events are kept.
    pub(super) fn attach(self: &Arc<Self>, key: &PeerKey, core: &PeerCore) {
        let world = Arc::downgrade(self);
        let local = key.clone();
        let _ = core.chat().subscribe(Arc::new(move |event| {
            if let (Some(world), Ok(event)) = (world.upgrade(), serde_json::to_value(event)) {
                world
                    .events
                    .lock()
                    .unwrap()
                    .entry(local.clone())
                    .or_default()
                    .push(event);
            }
        }));
        let world = Arc::downgrade(self);
        let local = key.clone();
        let _ = core.subscribe_events(Arc::new(move |event| {
            use crate::inbox::read_model::PeerEvent;
            if let Some(world) = world.upgrade() {
                let mut alerts = world.alerts.lock().unwrap();
                let counts = alerts.entry(local.clone()).or_default();
                match event {
                    PeerEvent::ChatSound { .. } => counts.0 += 1,
                    PeerEvent::Notification { notification }
                        if notification.kind == "chat-message" =>
                    {
                        counts.1 += 1
                    }
                    _ => {}
                }
            }
        }));
    }

    /// the real seal manager for `name` over a memory store; its device is the cast signer, so
    /// the seal's device names are the transport's keys, and it belongs to `identity`.
    #[cfg(feature = "seal")]
    pub(super) async fn options(
        self: &Arc<Self>,
        name: CastName,
        identity: &PeerKey,
    ) -> Result<PeerChatOptions, String> {
        use crate::seal::{DeviceSeed, MemorySealStore, SealOptions, SealRng};
        use sha2::{Digest, Sha256};
        let me = DeviceSeed {
            seed: Sha256::digest(format!("haruspex-cast:{}", name.as_str().replace('.', ":")))
                .into(),
            identity: identity.canonical_text().map_err(display)?,
        };
        let options: SealOptions = serde_json::from_value(json!({
            "current_suite": "mls-1",
            "tickets": { "suites": ["mls-1"], "per_suite": 2, "last_resort": 1, "refill_below": 1 },
        }))
        .map_err(display)?;
        let store = Arc::new(MemorySealStore::default());
        let rng = SealRng::Seeded(
            *blake3::hash(format!("haruspex-cast-rng:{}", name.as_str()).as_bytes()).as_bytes(),
        );
        let seal = Arc::new(crate::peer::ManagedSeal::open(store, me, options, rng).await?);
        Ok(PeerChatOptions::new(seal, None))
    }

    #[cfg(not(feature = "seal"))]
    pub(super) async fn options(
        self: &Arc<Self>,
        _name: CastName,
        _identity: &PeerKey,
    ) -> Result<PeerChatOptions, String> {
        Err("a sealed chat world needs the seal feature".into())
    }

    fn view(&self, key: &PeerKey) -> Value {
        let frames = self.tap.as_ref().map(|tap| tap.lock().unwrap().clone());
        let texts = self.texts.lock().unwrap();
        let contains = |bytes: &[u8]| {
            texts.iter().any(|text| {
                bytes
                    .windows(text.len().max(1))
                    .any(|window| window == text.as_bytes())
            })
        };
        let mut items = 0;
        let mut offers = 0;
        let mut readable = false;
        let mut sealed_ids = HashSet::new();
        let mut taken = HashSet::new();
        for frame in frames.iter().flatten() {
            let Ok(mut message) = serde_json::from_slice::<Value>(frame) else {
                readable |= contains(frame);
                continue;
            };
            let sealed = match message["type"].as_str() {
                Some("haruspex:seal-tickets") => {
                    offers += 1;
                    None
                }
                Some("haruspex:relay-items") => message
                    .get_mut("items")
                    .and_then(Value::as_array_mut)
                    .map(Vec::as_mut_slice),
                Some("haruspex:relay-put") => Some(std::slice::from_mut(&mut message)),
                Some("haruspex:relay-taken") => {
                    taken.extend(
                        message["ids"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(Value::as_str)
                            .map(str::to_owned),
                    );
                    None
                }
                _ => None,
            };
            // the sealed payloads are checked decoded, then left out so random base64 never
            // reads as a sent text.
            for item in sealed.into_iter().flatten() {
                if item["kind"] != "haruspex:mls" {
                    continue;
                }
                items += 1;
                if let Some(id) = item["id"].as_str() {
                    sealed_ids.insert(id.to_owned());
                }
                let payload = item["payload"].take();
                let payload = payload.as_str().unwrap_or_default();
                if let Some(payload) = crate::identity::signing::base64url_decode(payload) {
                    readable |= contains(&payload);
                }
            }
            readable |= any_string(&message, &mut |text| contains(text.as_bytes()));
        }
        let events = self.events.lock().unwrap().get(key).cloned();
        json!({
            "events": events.unwrap_or_default(),
            "wire": { "items": items, "taken": taken.intersection(&sealed_ids).count(), "ticketsTraded": offers > 0, "plaintext": readable },
        })
    }
}

/// whether any string value in `value` passes `check`; field names are skipped so a key like
/// `nonce` never reads as chat text.
fn any_string(value: &Value, check: &mut impl FnMut(&str) -> bool) -> bool {
    match value {
        Value::String(text) => check(text),
        Value::Array(items) => items.iter().any(|item| any_string(item, check)),
        Value::Object(fields) => fields.values().any(|item| any_string(item, check)),
        _ => false,
    }
}

fn cast(value: Option<&Value>) -> Option<PeerKey> {
    let text = value?.as_str()?;
    CastName::ADDRESSES
        .into_iter()
        .find(|name| name.as_str() == text)
        .map(|name| cast_key(name).clone())
}

fn cursor(value: Option<&Value>) -> Option<ChatCursor> {
    serde_json::from_value(value?.clone()).ok()
}

#[cfg(feature = "seal")]
async fn send_content(core: &PeerCore, to: &PeerKey, body: &[u8]) -> Result<(), String> {
    core.chat().send_content(to, body).await
}

#[cfg(not(feature = "seal"))]
async fn send_content(_core: &PeerCore, _to: &PeerKey, _body: &[u8]) -> Result<(), String> {
    Err("sendSealed needs the seal feature".into())
}

/// the cast name of a device as the seal names it (its canonical key text).
fn device_name(device: &str) -> String {
    CastName::ADDRESSES
        .into_iter()
        .find(|name| {
            cast_key(*name)
                .canonical_text()
                .is_ok_and(|text| text == device)
        })
        .map_or_else(|| device.to_owned(), |name| name.as_str().to_owned())
}

fn check<T>(result: Result<T, ChatError>, args: &Fields) -> Result<(), String> {
    let Some(refused) = args.get("refused") else {
        return result.map(|_| ()).map_err(display);
    };
    let actual = match result {
        Ok(_) => json!({ "ok": true }),
        Err(ChatError {
            limit: Some(limited),
            ..
        }) => limit_refusal(&limited),
        Err(error) => json!({ "ok": false, "reason": error.code.as_str(), "detail": error.detail }),
    };
    match_refusal(refused, &actual)
}

impl CoreScenarioPeer {
    fn identity(&self) -> &PeerKey {
        self.options
            .devices
            .as_ref()
            .map_or_else(|| self.options.signer.key(), |devices| &devices.identity)
    }

    pub(super) async fn chat_command(
        &self,
        core: &PeerCore,
        command: &str,
        args: &Fields,
    ) -> Result<(), String> {
        let thread = args
            .get("thread")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let chat = core.chat();
        match command {
            "seedChat" => {
                let me = self.identity().clone();
                let mut members = vec![me.clone()];
                for name in args
                    .get("with")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                {
                    members.push(cast(Some(name)).ok_or("seedChat names an unknown member")?);
                }
                let conversation = match members.as_slice() {
                    [a, b] => pair_thread(a, b).map_err(display)?,
                    _ => thread.to_owned(),
                };
                let mut messages = Vec::new();
                for (index, message) in args
                    .get("messages")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .enumerate()
                {
                    let author = cast(message.get("from")).unwrap_or_else(|| me.clone());
                    let text = message["text"].as_str().unwrap_or_default();
                    let at = message["at"].as_i64().unwrap_or_default();
                    let id = match message["nonce"].as_str() {
                        Some(nonce) => chat_id(&author, nonce).map_err(display)?,
                        None => format!("{thread}-{}", index + 1),
                    };
                    let mut stored = StoredChatMessage::new(&id, &conversation, author, at, text);
                    if stored.author == me {
                        stored.status = Some(ChatMessageStatus::Delivered);
                    }
                    messages.push(stored);
                }
                let created_at = args
                    .get("createdAt")
                    .and_then(Value::as_i64)
                    .or_else(|| messages.first().map(|message| message.sent_at))
                    .unwrap_or_default();
                let record = ThreadRecord {
                    thread_id: conversation,
                    members,
                    created_at,
                };
                write_chat_history(self.options.store.as_ref(), &record, &messages)
                    .await
                    .map_err(display)
            }
            "sendMessage" => {
                let text = args.get("text").and_then(Value::as_str).unwrap_or_default();
                let thread = match cast(args.get("with")) {
                    Some(friend) => match chat.open(&friend).await {
                        Ok(thread) => thread,
                        Err(error) => return check(Err::<(), _>(error), args),
                    },
                    None => thread.to_owned(),
                };
                self.options
                    .chat_world
                    .texts
                    .lock()
                    .unwrap()
                    .push(text.to_owned());
                let mut input = ChatSendInput::new(text);
                if let Some(reply_to) = args.get("replyTo").and_then(Value::as_str) {
                    input = input.with_reply_to(reply_to);
                }
                check(chat.send(&thread, input).await, args)
            }
            "reactMessage" => {
                let thread = match cast(args.get("with")) {
                    Some(friend) => chat.open(&friend).await.map_err(display)?,
                    None => thread.to_owned(),
                };
                let message = args
                    .get("message")
                    .and_then(Value::as_str)
                    .ok_or("reactMessage needs a message")?;
                let key = args
                    .get("key")
                    .and_then(Value::as_str)
                    .ok_or("reactMessage needs a key")?;
                let on = args
                    .get("on")
                    .and_then(Value::as_bool)
                    .ok_or("reactMessage needs on")?;
                check(chat.react(&thread, message, key, on).await, args)
            }
            "sendSealed" => {
                let to = cast(args.get("to")).ok_or("sendSealed needs a known peer")?;
                let content = args.get("body").cloned().unwrap_or_else(|| json!({
                    "v": 2, "kind": "text",
                    "nonce": args.get("nonce").and_then(Value::as_str).unwrap_or("00000000000000000000000000000001"),
                    "at": args.get("at").and_then(Value::as_i64).unwrap_or(self.options.clock.now().get()),
                    "text": args.get("text").and_then(Value::as_str).unwrap_or_default(),
                }));
                if let Some(text) = content["text"].as_str().filter(|text| !text.is_empty()) {
                    self.options
                        .chat_world
                        .texts
                        .lock()
                        .unwrap()
                        .push(text.to_owned());
                }
                let body = serde_json::to_vec(&content).map_err(display)?;
                let sent = send_content(core, &to, &body).await;
                match args.get("refused") {
                    // a stranger holds no tickets of the receiver, so its seal refuses first.
                    Some(refused) => {
                        let actual = match sent {
                            Ok(()) => json!({ "ok": true }),
                            Err(reason) => json!({ "ok": false, "reason": reason }),
                        };
                        match_refusal(refused, &actual)
                    }
                    None => sent,
                }
            }
            "upgradeChat" => chat.upgrade_for_scenario().await.map_err(display),
            "openChat" => {
                let friend = cast(args.get("with")).ok_or("openChat needs a known friend")?;
                check(chat.open(&friend).await, args)
            }
            "markRead" => {
                let up_to = if args.get("upTo").and_then(Value::as_str) == Some("latest") {
                    let newest = OrderedPage::Before {
                        cursor: None,
                        limit: 1,
                    };
                    let page = chat.messages(thread, newest).await.map_err(display)?;
                    page.items.first().map(|message| ChatCursor {
                        at: message.sent_at,
                        id: message.id.clone(),
                    })
                } else {
                    cursor(args.get("upTo"))
                };
                let up_to = up_to.ok_or("markRead needs a cursor or latest")?;
                check(chat.mark_read(thread, &up_to).await, args)
            }
            "setChatContext" | "muteChat" => {
                let friend = cast(args.get("with"));
                let thread = if let Some(friend) = &friend {
                    Some(
                        chat.threads()
                            .await
                            .map_err(display)?
                            .into_iter()
                            .find(|summary| summary.members == [friend.clone()])
                            .map(|summary| summary.id)
                            .ok_or("no chat thread with that peer")?,
                    )
                } else {
                    args.get("thread")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                };
                if command == "muteChat" {
                    let thread = thread.ok_or("muteChat needs a thread")?;
                    check(
                        chat.mute(&thread, args.get("on") == Some(&Value::Bool(true)))
                            .await,
                        args,
                    )
                } else {
                    core.notifications()
                        .set_context(crate::inbox::read_model::NotificationContext {
                            focused: args.get("focused") == Some(&Value::Bool(true)),
                            thread,
                        })
                        .await
                        .map_err(display)
                }
            }
            _ => {
                let thread = match cast(args.get("with")) {
                    Some(friend) => chat
                        .threads()
                        .await
                        .map_err(display)?
                        .into_iter()
                        .find(|summary| summary.members == [friend.clone()])
                        .map(|summary| summary.id)
                        .ok_or("no chat thread with that peer")?,
                    None => thread.to_owned(),
                };
                let thread = thread.as_str();
                let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(50) as usize;
                let mut last = self.chat_page.lock().await;
                let from = |value: Option<&Value>| match value {
                    Some(Value::String(next)) if next == "next" => {
                        last.as_ref().and_then(|page| page.next.clone())
                    }
                    other => cursor(other),
                };
                let page = match from(args.get("after")) {
                    Some(cursor) => OrderedPage::After { cursor, limit },
                    None => OrderedPage::Before {
                        cursor: from(args.get("before")),
                        limit,
                    },
                };
                *last = Some(chat.messages(thread, page).await.map_err(display)?);
                Ok(())
            }
        }
    }

    pub(super) async fn chat_view(
        &self,
        core: &PeerCore,
        chat: &PeerChatSnapshot,
    ) -> Result<Value, String> {
        let threads = chat
            .threads
            .iter()
            .map(|thread| {
                Ok(json!({
                    "id": thread.id,
                    "with": thread.members.iter().map(name_of).collect::<Result<Vec<_>, String>>()?,
                    "unread": thread.unread,
                    "muted": thread.muted,
                    "last": thread.last_message.as_ref().map(|message| &message.text),
                    "lastActivityAt": thread.last_activity_at,
                }))
            })
            .collect::<Result<Vec<_>, String>>()?;
        let mut view = json!({ "threads": threads, "unreadTotal": chat.unread_total });
        let (sounds, notifications) = self
            .options
            .chat_world
            .alerts
            .lock()
            .unwrap()
            .get(self.options.signer.key())
            .copied()
            .unwrap_or_default();
        view["alerts"] = json!({ "sounds": sounds, "notifications": notifications });
        if let Some(page) = self.chat_page.lock().await.as_ref() {
            let items = page
                .items
                .iter()
                .map(|message| {
                    Ok(json!({
                        "id": message.id,
                        "from": name_of(&message.author)?,
                        "text": message.text,
                        "at": message.sent_at,
                        "status": message.status,
                        "heldBy": message.held_by.join(","),
                        "reply": message.reply,
                        "reactions": message.reactions,
                    }))
                })
                .collect::<Result<Vec<_>, String>>()?;
            // the page's order as one value, since an expected list matches in any order.
            let texts: Vec<_> = page
                .items
                .iter()
                .map(|message| message.text.as_str())
                .collect();
            view["page"] = json!({ "items": items, "texts": texts.join(","), "next": page.next });
        }
        if self.options.chat.is_some() {
            let (unknown, waiting) = core.chat().backlog_for_scenario().await.map_err(display)?;
            view["unknown"] = json!(unknown);
            view["waiting"] = json!(waiting.values().sum::<usize>());
            view["waitingTargets"] = json!(waiting);
            let sealed = self.options.chat_world.view(self.options.signer.key());
            view["events"] = sealed["events"].clone();
            view["wire"] = sealed["wire"].clone();
            let mut threads = Vec::new();
            for thread in &chat.sealed {
                threads.push(json!({
                    "with": name_of(&thread.peer)?,
                    "state": thread.state,
                    "devices": thread.devices.iter().map(|device| device_name(device)).collect::<Vec<_>>(),
                    "classicalOnly": thread.classical_only,
                }));
            }
            view["sealed"] = Value::Array(threads);
        }
        Ok(view)
    }
}
