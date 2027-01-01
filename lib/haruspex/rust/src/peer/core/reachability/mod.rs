pub(super) mod version;

use std::collections::{BTreeMap, HashMap};

use serde::de::{Deserialize, Deserializer, IgnoredAny, MapAccess, Visitor};

use crate::{
    identity::PeerKey,
    social::{decide_reachability, Admission, FriendRequestStatus, MessageClass, Reachability},
};

use super::{Context, PeerError, PeerFinding};

#[derive(Default)]
pub(super) struct Budget {
    senders: HashMap<PeerKey, usize>,
    total: usize,
    resets_at: i64,
    drops: BTreeMap<&'static str, usize>,
}

impl Budget {
    pub(super) fn allow(&mut self, peer: &PeerKey, now: i64) -> bool {
        self.allow_with_limits(peer, now, 20, 200)
    }

    /// whether `peer` still has room under the limits, without spending any.
    pub(super) fn has_room(
        &mut self,
        peer: &PeerKey,
        now: i64,
        per_key: usize,
        total: usize,
    ) -> bool {
        if now >= self.resets_at {
            self.senders.clear();
            self.total = 0;
            self.resets_at = now.saturating_add(60_000);
        }
        self.total < total && self.senders.get(peer).copied().unwrap_or_default() < per_key
    }

    pub(super) fn allow_with_limits(
        &mut self,
        peer: &PeerKey,
        now: i64,
        per_key: usize,
        total: usize,
    ) -> bool {
        if now >= self.resets_at {
            self.senders.clear();
            self.total = 0;
            self.resets_at = now.saturating_add(60_000);
        }
        let used = self.senders.get(peer).copied().unwrap_or_default();
        if self.total >= total || used >= per_key {
            return false;
        }
        self.senders.insert(peer.clone(), used + 1);
        self.total += 1;
        true
    }

    pub(super) fn drop_frame(&mut self, class: &'static str) {
        *self.drops.entry(class).or_default() += 1;
    }

    pub(super) fn summary(&self) -> Option<PeerFinding> {
        (!self.drops.is_empty()).then(|| PeerFinding {
            code: "reachability_dropped",
            detail: serde_json::json!({ "counts": self.drops }).to_string(),
            count: None,
        })
    }
}

struct TypeField(Option<String>);

impl<'de> Deserialize<'de> for TypeField {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct TypeVisitor;
        impl<'de> Visitor<'de> for TypeVisitor {
            type Value = TypeField;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a frame type")
            }
            fn visit_str<E: serde::de::Error>(self, value: &str) -> Result<Self::Value, E> {
                Ok(TypeField(Some(value.to_owned())))
            }
            fn visit_bool<E: serde::de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(TypeField(None))
            }
            fn visit_i64<E: serde::de::Error>(self, _: i64) -> Result<Self::Value, E> {
                Ok(TypeField(None))
            }
            fn visit_u64<E: serde::de::Error>(self, _: u64) -> Result<Self::Value, E> {
                Ok(TypeField(None))
            }
            fn visit_f64<E: serde::de::Error>(self, _: f64) -> Result<Self::Value, E> {
                Ok(TypeField(None))
            }
            fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> {
                Ok(TypeField(None))
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(TypeField(None))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(TypeField(None))
            }
        }
        deserializer.deserialize_any(TypeVisitor)
    }
}

struct FrameType(Option<String>);

impl<'de> Deserialize<'de> for FrameType {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct FrameVisitor;
        impl<'de> Visitor<'de> for FrameVisitor {
            type Value = FrameType;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a frame object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut kind = None;
                while let Some(key) = map.next_key::<String>()? {
                    if key == "type" {
                        kind = map.next_value::<TypeField>()?.0;
                    } else {
                        map.next_value::<IgnoredAny>()?;
                    }
                }
                Ok(FrameType(kind))
            }
        }
        deserializer.deserialize_map(FrameVisitor)
    }
}

pub(super) fn class(frame: &[u8]) -> (MessageClass, &'static str) {
    match serde_json::from_slice::<FrameType>(frame)
        .ok()
        .and_then(|frame| frame.0)
        .as_deref()
    {
        Some("hello" | "hello-ok") => (MessageClass::Hello, "hello"),
        Some("friend-request") => (MessageClass::FriendRequest, "friend_request"),
        Some("friend-accept" | "friend-reject" | "friend-accept-ack") => {
            (MessageClass::FriendOutcome, "friend_outcome")
        }
        Some("haruspex:relay-put") => (MessageClass::RelayPut, "relay_put"),
        Some("haruspex:relay-items") => (MessageClass::RelayItems, "relay_items"),
        Some("haruspex:device-ops") => (MessageClass::Other, "device_ops"),
        Some("heartbeat") => (MessageClass::Heartbeat, "heartbeat"),
        Some("profile-request" | "profile-response") => (MessageClass::Profile, "profile"),
        Some(kind) if super::access::app_data_addressed(kind).is_some() => {
            (MessageClass::Other, "app_data")
        }
        _ => (MessageClass::Other, "other"),
    }
}

impl Context {
    pub(super) async fn app_peer_allowed(&self, peer: &PeerKey) -> Result<bool, PeerError> {
        if self.state.lock().await.reachability == Reachability::Nobody {
            return Ok(false);
        }
        self.app_peers_unblocked(&[peer]).await
    }

    pub(super) async fn app_peers_unblocked(&self, peers: &[&PeerKey]) -> Result<bool, PeerError> {
        let snapshot = self.read(self.scope(peers.iter().copied())).await?;
        Ok(!snapshot.edges.iter().any(|edge| {
            edge.deleted_at.is_none()
                && edge
                    .peer_key
                    .as_ref()
                    .is_some_and(|key| peers.contains(&key))
                && edge.status == crate::friend::FriendStatus::Blocked
        }))
    }

    pub(super) async fn budget_frame(&self, device: &PeerKey, _frame: &[u8]) -> bool {
        let mut budget = self.inbound_budget.lock().unwrap();
        if !budget.allow(device, self.options.clock.now().get()) {
            budget.drop_frame("unclassified");
            return false;
        }
        true
    }

    pub(super) fn drop_frame(&self, frame: &[u8]) {
        self.inbound_budget
            .lock()
            .unwrap()
            .drop_frame(class(frame).1);
    }

    pub(super) async fn admit(&self, from: &PeerKey, frame: &[u8]) -> Result<Admission, PeerError> {
        let now = self.options.clock.now();
        let (kind, label) = class(frame);
        let state = self.state.lock().await;
        let decision = if matches!(state.reachability, Reachability::Nobody) {
            Admission::Drop
        } else {
            let snapshot = self.read(self.scope([from])).await?;
            let edge = snapshot
                .edges
                .iter()
                .find(|edge| edge.deleted_at.is_none() && edge.peer_key.as_ref() == Some(from));
            let pending = snapshot.outbound_requests.iter().any(|request| {
                request.body.to.key == *from
                    && request.body.status == FriendRequestStatus::Pending
                    && request.envelope.deleted_at.is_none()
                    && request.body.expires_at.is_none_or(|expires| expires > now)
            });
            decide_reachability(
                state.reachability,
                edge.map(|edge| edge.status),
                kind,
                pending,
            )
        };
        if decision == Admission::Drop {
            self.inbound_budget.lock().unwrap().drop_frame(label);
        }
        Ok(decision)
    }
}

#[cfg(test)]
mod tests;
