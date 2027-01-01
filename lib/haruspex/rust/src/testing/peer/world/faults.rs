use std::{
    collections::HashMap,
    io,
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use serde_json::Value;

use crate::{
    identity::PeerKey,
    peer::{
        sign_fixture_message, Cancel, Clock, DialError, ReachableHandler, Stream, StreamHandler,
        Transport,
    },
    protocol::CoreMessage,
    relay::{
        PurgeScope, RelayItem, RelayPolicy, RelayPutResult, RelayStore, RelayTarget, SlotBinding,
        VerifiedProof,
    },
    social::UnixMillis,
};

use super::{
    super::{Alters, CastName, ManualClock, Sends},
    CastSigner,
};

pub(super) struct Outgoing<T> {
    pub transport: T,
    pub faults: Faults,
}

#[derive(Clone)]
pub(super) struct Faults {
    pub sends: Option<Sends>,
    pub request_attempts: Arc<Mutex<HashMap<(PeerKey, String), u8>>>,
    pub alters: Option<Alters>,
    pub wrong_avatar: bool,
    pub delayed_avatar: Option<ManualClock>,
    pub previous: Option<(CastName, ManualClock)>,
    pub newer: bool,
    pub group_version: Option<i64>,
    pub sync_totals: Option<super::sync::SyncTotals>,
}

struct AlterFrame {
    inner: Box<dyn Stream>,
    peer: PeerKey,
    faults: Faults,
}

const MONTH_MS: i64 = 30 * 86_400_000;

pub(super) fn relay_store(
    store: Arc<dyn RelayStore>,
    alters: Option<Alters>,
) -> Arc<dyn RelayStore> {
    if alters == Some(Alters::Expiry) {
        Arc::new(ExtendingExpiry(store))
    } else {
        store
    }
}

struct ExtendingExpiry(Arc<dyn RelayStore>);

#[async_trait]
impl RelayStore for ExtendingExpiry {
    async fn put(
        &self,
        item: &RelayItem,
        policy: &RelayPolicy,
    ) -> Result<RelayPutResult, crate::error::StoreError> {
        let item = RelayItem {
            expires_at: UnixMillis::new(item.expires_at.get().saturating_add(MONTH_MS))
                .expect("scenario expiry remains in the safe range"),
            ..item.clone()
        };
        // the faulty hub ignores its own hold limit too, so the copy outlives the signed deadline.
        let policy = RelayPolicy {
            max_ttl_ms: u64::MAX,
            ..policy.clone()
        };
        self.0.put(&item, &policy).await
    }

    async fn for_target(
        &self,
        target: &RelayTarget,
        limit: usize,
    ) -> Result<Vec<RelayItem>, crate::error::StoreError> {
        self.0.for_target(target, limit).await
    }

    async fn of_kinds(
        &self,
        kinds: &[&str],
        limit: usize,
    ) -> Result<Vec<RelayItem>, crate::error::StoreError> {
        self.0.of_kinds(kinds, limit).await
    }

    async fn get(
        &self,
        target: &RelayTarget,
        ids: &[String],
    ) -> Result<Vec<RelayItem>, crate::error::StoreError> {
        self.0.get(target, ids).await
    }

    async fn list(
        &self,
        target: &RelayTarget,
        after: Option<&str>,
        limit: usize,
    ) -> Result<Vec<RelayItem>, crate::error::StoreError> {
        self.0.list(target, after, limit).await
    }

    async fn remove(
        &self,
        target: &RelayTarget,
        ids: &[String],
    ) -> Result<(), crate::error::StoreError> {
        self.0.remove(target, ids).await
    }

    async fn retract(
        &self,
        handed_by: &PeerKey,
        ids: &[String],
    ) -> Result<u64, crate::error::StoreError> {
        self.0.retract(handed_by, ids).await
    }

    async fn purge(&self, scope: PurgeScope) -> Result<u64, crate::error::StoreError> {
        self.0.purge(scope).await
    }

    async fn forget(
        &self,
        device: &PeerKey,
        kinds: &[&str],
    ) -> Result<u64, crate::error::StoreError> {
        self.0.forget(device, kinds).await
    }

    async fn forgotten(&self, device: &PeerKey) -> Result<bool, crate::error::StoreError> {
        self.0.forgotten(device).await
    }

    async fn expire(&self, now: UnixMillis) -> Result<u64, crate::error::StoreError> {
        self.0.expire(now).await
    }

    async fn bind_and_put(
        &self,
        item: &RelayItem,
        proof: &VerifiedProof,
        policy: &RelayPolicy,
    ) -> Result<RelayPutResult, crate::error::StoreError> {
        self.0.bind_and_put(item, proof, policy).await
    }

    async fn retract_slot(
        &self,
        kind: &str,
        locator: &[u8; 32],
        slot: &str,
        expected_write_pub: &PeerKey,
        seq: u64,
        now: UnixMillis,
    ) -> Result<u64, crate::error::StoreError> {
        self.0
            .retract_slot(kind, locator, slot, expected_write_pub, seq, now)
            .await
    }

    async fn slot(
        &self,
        kind: &str,
        locator: &[u8; 32],
    ) -> Result<Option<SlotBinding>, crate::error::StoreError> {
        self.0.slot(kind, locator).await
    }

    async fn put_admission(
        &self,
        item: &RelayItem,
        policy: &RelayPolicy,
        app: &str,
        applicant: &PeerKey,
    ) -> Result<RelayPutResult, crate::error::StoreError> {
        self.0.put_admission(item, policy, app, applicant).await
    }
}

#[async_trait]
impl<T: Transport> Transport for Outgoing<T> {
    fn self_key(&self) -> &PeerKey {
        self.transport.self_key()
    }

    async fn dial(&self, to: &PeerKey) -> Result<Box<dyn Stream>, DialError> {
        let inner = self.transport.dial(to).await?;
        if !self.faults.active() {
            return Ok(inner);
        }
        Ok(Box::new(AlterFrame {
            inner,
            peer: to.clone(),
            faults: self.faults.clone(),
        }))
    }

    fn on_stream(&self, handler: StreamHandler) -> Cancel {
        if !self.faults.active() {
            return self.transport.on_stream(handler);
        }

        let faults = self.faults.clone();
        self.transport.on_stream(Arc::new(move |from, inner| {
            handler(
                from.clone(),
                Box::new(AlterFrame {
                    inner,
                    peer: from,
                    faults: faults.clone(),
                }),
            )
        }))
    }

    fn on_reachable(&self, handler: ReachableHandler) -> Cancel {
        self.transport.on_reachable(handler)
    }
}

impl Faults {
    fn active(&self) -> bool {
        matches!(
            self.sends,
            Some(
                Sends::Unsigned
                    | Sends::UnsignedFirstRetry
                    | Sends::TamperedDeadline
                    | Sends::MalformedApps
            )
        ) || self.alters == Some(Alters::Payload)
            || self.wrong_avatar
            || self.delayed_avatar.is_some()
            || self.previous.is_some()
            || self.newer
            || self.group_version.is_some()
            || self.sync_totals.is_some()
    }
}

/// whether a frame is a relay-items batch carrying an `app-added` inbox item.
fn carries_app_added(frame: &[u8]) -> bool {
    let Ok(message) = serde_json::from_slice::<Value>(frame) else {
        return false;
    };
    message["type"] == "haruspex:relay-items"
        && message["items"].as_array().is_some_and(|items| {
            items.iter().any(|item| {
                item["kind"] == crate::protocol::INBOX_ITEM_KIND
                    && item["payload"]
                        .as_str()
                        .and_then(crate::identity::signing::base64url_decode)
                        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                        .is_some_and(|item| item["kind"] == "app-added")
            })
        })
}

fn resign_group(message: &mut Value, name: CastName, recipient: &PeerKey) -> io::Result<()> {
    let body = message
        .as_object_mut()
        .ok_or_else(|| io::Error::other("expected an object frame"))?;
    body.remove("signature");
    let signer = super::super::cast_signer(name);
    let text = crate::record::canonical_json(&serde_json::json!([
        "haruspex:groups",
        signer.key(),
        recipient,
        body,
    ]))
    .map_err(io::Error::other)?;
    body.insert(
        "signature".to_owned(),
        serde_json::to_value(signer.sign(text.as_bytes()))?,
    );
    Ok(())
}

#[async_trait]
impl Stream for AlterFrame {
    async fn send(&self, frame: Vec<u8>) -> io::Result<()> {
        let mut message: Value = serde_json::from_slice(&frame)?;
        if let Some(totals) = &self.faults.sync_totals {
            totals.count(&message);
        }
        if let Some(version) = self.faults.group_version {
            if matches!(message["type"].as_str(), Some("hello" | "hello-ok")) {
                message["capabilities"]["features"]["groups"] = version.into();
            }
        }
        if let Some((name, clock)) = &self.faults.previous {
            let fields: Option<&[&str]> = match message["type"].as_str() {
                Some("friend-request") => Some(&["sentAt", "expiresAt", "apps"]),
                Some("friend-accept" | "friend-reject") => Some(&["resolvedAt", "requestDeadline"]),
                Some("profile-response") => Some(&["status"]),
                _ => None,
            };
            if let Some(fields) = fields {
                let body = message
                    .as_object_mut()
                    .ok_or_else(|| io::Error::other("expected an object frame"))?;
                for field in fields {
                    body.remove(*field);
                }
                let mut core: CoreMessage = serde_json::from_value(message)?;
                // the sender signs for the person it reaches, not the device that carries it.
                let person = super::super::cast_by_key(&self.peer).map_or(&self.peer, |member| {
                    super::super::cast_key(member.name.identity())
                });
                sign_fixture_message(&CastSigner(*name), person, &mut core, clock.now())
                    .map_err(io::Error::other)?;
                message = serde_json::to_value(core)?;
            }
            let card = match message["type"].as_str() {
                Some("haruspex:group-invite") => message.get_mut("card"),
                Some("haruspex:group-notice") if message["notice"]["kind"] == "updated" => {
                    message["notice"].get_mut("card")
                }
                _ => None,
            }
            .and_then(Value::as_object_mut);
            // an older owner's card has no picture and no creation time.
            if let Some(card) = card {
                let fields = card.len();
                card.remove("avatar");
                card.remove("created_at");
                if card.len() != fields {
                    resign_group(&mut message, *name, &self.peer)?;
                }
            }
        }
        if message["type"] == "haruspex:avatar" {
            if let Some(data) = message["data"].as_str() {
                if self.faults.wrong_avatar {
                    message["data"] = Value::String("data:image/png;base64,AQ==".to_owned());
                } else if data != super::probe::PICTURE
                    && self
                        .faults
                        .delayed_avatar
                        .as_ref()
                        .is_some_and(|clock| clock.now().get() < 1_700_000_030_000)
                {
                    message["data"] = Value::Null;
                }
            }
        }
        if let (Some(mode), Some(body)) = (self.faults.sends, message.as_object_mut()) {
            match mode {
                Sends::Unsigned => {
                    body.remove("signature");
                }
                Sends::UnsignedFirstRetry => {
                    if body.get("type").and_then(Value::as_str) == Some("friend-request")
                        && body
                            .get("requestId")
                            .and_then(Value::as_str)
                            .is_some_and(|id| {
                                let mut attempts = self.faults.request_attempts.lock().unwrap();
                                let count = attempts
                                    .entry((self.peer.clone(), id.to_owned()))
                                    .or_default();
                                *count = count.saturating_add(1);
                                *count == 2
                            })
                    {
                        body.remove("signature");
                    }
                }
                Sends::TamperedDeadline => {
                    for field in ["expiresAt", "requestDeadline"] {
                        if let Some(at) = body.get(field).and_then(Value::as_i64) {
                            body.insert(field.to_owned(), Value::from(at + MONTH_MS));
                        }
                    }
                }
                Sends::VouchedClaim => {}
                Sends::MalformedApps => {
                    if body.get("type").and_then(Value::as_str) == Some("friend-request")
                        && body.contains_key("apps")
                    {
                        body.insert("apps".to_owned(), Value::from("a"));
                    }
                }
            }
        }
        if self.faults.alters == Some(Alters::Payload)
            && message.get("type").and_then(Value::as_str) == Some("haruspex:relay-items")
        {
            if let Some(items) = message.get_mut("items").and_then(Value::as_array_mut) {
                for item in items {
                    if let Some(payload) = item
                        .get("payload")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                    {
                        if let Some(first) = payload.chars().next() {
                            let replacement = if first == 'A' { 'B' } else { 'A' };
                            item["payload"] =
                                Value::String(format!("{replacement}{}", &payload[1..]));
                        }
                    }
                }
            }
        }
        if self.faults.newer {
            if matches!(
                message["type"].as_str(),
                Some("friend-request" | "friend-accept" | "friend-reject" | "friend-remove")
            ) {
                self.inner
                    .send(serde_json::to_vec(
                        &serde_json::json!({"type": "teleport", "v": 1}),
                    )?)
                    .await?;
            }
            if let Some(features) = message
                .get_mut("capabilities")
                .and_then(|capabilities| capabilities.get_mut("features"))
                .and_then(Value::as_object_mut)
            {
                features.insert("teleport".to_owned(), 1.into());
            }
            if let Some(body) = message.as_object_mut() {
                body.insert("future".to_owned(), 1.into());
            }
        }
        self.inner.send(serde_json::to_vec(&message)?).await
    }

    async fn next_frame(&self) -> io::Result<Option<Vec<u8>>> {
        let frame = self.inner.next_frame().await?;
        if let Some(frame) = frame.as_ref().filter(|_| self.faults.previous.is_some()) {
            if carries_app_added(frame) {
                // an older build has no app-added intake: its share intake refuses the kind.
                let refusal = serde_json::json!({"type": "error", "v": 1, "code": "invalid_share",
                    "message": "invalid share"});
                self.inner.send(serde_json::to_vec(&refusal)?).await?;
                return Ok(None);
            }
        }
        if let Some(frame) = frame
            .as_ref()
            .filter(|_| self.faults.group_version == Some(1))
        {
            let mut message: Value = serde_json::from_slice(frame)?;
            if message["type"] == "hello" && message["capabilities"]["features"]["groups"] != 1 {
                if let Some(features) = message["capabilities"]["features"].as_object_mut() {
                    features.remove("groups");
                    return Ok(Some(serde_json::to_vec(&message)?));
                }
            }
        }
        Ok(frame)
    }

    fn close(&self) {
        self.inner.close();
    }
}
