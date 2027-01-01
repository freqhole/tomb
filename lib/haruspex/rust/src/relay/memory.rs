//! a relay store in a map; for tests and peers that keep nothing across restarts.

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, MutexGuard};

use async_trait::async_trait;

use super::policy::{
    admission_refusal, bound_locator, check_binding, check_put, held_expiry, replaces, RelayHeld,
};
use super::store::{
    PurgeScope, RelayItem, RelayPolicy, RelayPutResult, RelayRefusal, RelayStore, SlotBinding,
    VerifiedProof,
};
use super::target::RelayTarget;
use crate::error::StoreError;
use crate::identity::PeerKey;
use crate::social::UnixMillis;

#[derive(Debug, Default)]
pub struct MemoryRelayStore {
    held: Mutex<Held>,
}

#[derive(Debug, Default)]
struct Held {
    items: HashMap<(RelayTarget, String), RelayItem>,
    slots: HashMap<(String, [u8; 32]), SlotBinding>,
    slot_expiries: HashMap<(String, [u8; 32]), UnixMillis>,
    forgotten: HashSet<PeerKey>,
    /// the app and applicant identity of each held request copy.
    admission: HashMap<(RelayTarget, String), (String, PeerKey)>,
}

impl Held {
    fn put(
        &mut self,
        item: &RelayItem,
        policy: &RelayPolicy,
        proof: Option<RelayRefusal>,
        any_sender: bool,
    ) -> RelayPutResult {
        let held = RelayHeld::tally(self.items.values(), item, any_sender);
        let result = check_put(item, policy, &held, proof);
        if result == RelayPutResult::Stored {
            self.items
                .retain(|_, held| !replaces(item, held, any_sender));
            let stored = RelayItem {
                expires_at: held_expiry(item, policy),
                ..item.clone()
            };
            self.items
                .insert((item.target.clone(), item.id.clone()), stored);
        }
        result
    }

    fn put_admission(
        &mut self,
        item: &RelayItem,
        policy: &RelayPolicy,
        app: &str,
        applicant: &PeerKey,
    ) -> RelayPutResult {
        let now = item.received_at;
        let items = &self.items;
        self.admission.retain(|key, _| items.contains_key(key));
        let live = |key: &(RelayTarget, String)| {
            self.items
                .get(key)
                .is_some_and(|held| held.expires_at > now)
        };
        let key = (item.target.clone(), item.id.clone());
        if let Some((held_app, held_applicant)) = self.admission.get(&key).filter(|_| live(&key)) {
            return if held_app == app && held_applicant == applicant {
                RelayPutResult::Duplicate
            } else {
                RelayPutResult::Refused {
                    reason: RelayRefusal::BadProof,
                }
            };
        }
        let same_app: Vec<&PeerKey> = self
            .admission
            .iter()
            .filter(|(key, (held_app, _))| key.0 == item.target && held_app == app && live(key))
            .map(|(_, (_, held_applicant))| held_applicant)
            .collect();
        if let Some(reason) = admission_refusal(
            same_app.len(),
            same_app.iter().filter(|held| **held == applicant).count(),
        ) {
            return RelayPutResult::Refused { reason };
        }
        let result = self.put(item, policy, None, false);
        if result == RelayPutResult::Stored {
            self.admission
                .insert(key, (app.to_owned(), applicant.clone()));
        }
        result
    }

    /// deletes the matching items; slot bindings outlive their items until expiry.
    fn delete(&mut self, gone: impl Fn(&RelayItem) -> bool) -> u64 {
        let before = self.items.len();
        self.items.retain(|_, held| !gone(held));
        (before - self.items.len()) as u64
    }

    fn oldest_first(&self, target: &RelayTarget) -> Vec<RelayItem> {
        let mut held: Vec<_> = self
            .items
            .values()
            .filter(|held| &held.target == target)
            .cloned()
            .collect();
        held.sort_by(|a, b| (a.received_at, &a.id).cmp(&(b.received_at, &b.id)));
        held
    }
}

impl MemoryRelayStore {
    fn held(&self) -> MutexGuard<'_, Held> {
        self.held.lock().expect("relay store lock")
    }
}

#[async_trait]
impl RelayStore for MemoryRelayStore {
    async fn put(
        &self,
        item: &RelayItem,
        policy: &RelayPolicy,
    ) -> Result<RelayPutResult, StoreError> {
        Ok(self.held().put(item, policy, None, false))
    }

    async fn put_admission(
        &self,
        item: &RelayItem,
        policy: &RelayPolicy,
        app: &str,
        applicant: &PeerKey,
    ) -> Result<RelayPutResult, StoreError> {
        Ok(self.held().put_admission(item, policy, app, applicant))
    }

    async fn for_target(
        &self,
        target: &RelayTarget,
        limit: usize,
    ) -> Result<Vec<RelayItem>, StoreError> {
        let mut held = self.held().oldest_first(target);
        held.truncate(limit);
        Ok(held)
    }

    async fn get(
        &self,
        target: &RelayTarget,
        ids: &[String],
    ) -> Result<Vec<RelayItem>, StoreError> {
        let mut held = self.held().oldest_first(target);
        held.retain(|held| ids.contains(&held.id));
        Ok(held)
    }

    async fn of_kinds(&self, kinds: &[&str], limit: usize) -> Result<Vec<RelayItem>, StoreError> {
        let mut held: Vec<_> = self
            .held()
            .items
            .values()
            .filter(|held| kinds.contains(&held.kind.as_str()))
            .cloned()
            .collect();
        held.sort_by(|a, b| (a.received_at, &a.id).cmp(&(b.received_at, &b.id)));
        held.truncate(limit);
        Ok(held)
    }

    async fn list(
        &self,
        target: &RelayTarget,
        after: Option<&str>,
        limit: usize,
    ) -> Result<Vec<RelayItem>, StoreError> {
        let held = self.held().oldest_first(target);
        let start = after
            .and_then(|after| held.iter().position(|held| held.id == after))
            .map_or(0, |at| at + 1);
        Ok(held.into_iter().skip(start).take(limit).collect())
    }

    async fn remove(&self, target: &RelayTarget, ids: &[String]) -> Result<(), StoreError> {
        self.held()
            .delete(|held| &held.target == target && ids.contains(&held.id));
        Ok(())
    }

    async fn retract(&self, handed_by: &PeerKey, ids: &[String]) -> Result<u64, StoreError> {
        Ok(self
            .held()
            .delete(|held| &held.handed_by == handed_by && ids.contains(&held.id)))
    }

    async fn purge(&self, scope: PurgeScope) -> Result<u64, StoreError> {
        Ok(self.held().delete(|held| match &scope {
            PurgeScope::Target(target) => &held.target == target,
            PurgeScope::HandedBy { target, peer } => {
                &held.target == target && &held.handed_by == peer
            }
        }))
    }

    async fn forget(&self, device: &PeerKey, kinds: &[&str]) -> Result<u64, StoreError> {
        let mut held = self.held();
        held.forgotten.insert(device.clone());
        let target = RelayTarget::Peer(device.clone());
        Ok(held.delete(|item| item.target == target && kinds.contains(&item.kind.as_str())))
    }

    async fn forgotten(&self, device: &PeerKey) -> Result<bool, StoreError> {
        Ok(self.held().forgotten.contains(device))
    }

    async fn expire(&self, now: UnixMillis) -> Result<u64, StoreError> {
        let mut held = self.held();
        let removed = held.delete(|item| item.expires_at <= now);
        let expired: Vec<_> = held
            .slot_expiries
            .iter()
            .filter(|(_, expires_at)| **expires_at <= now)
            .map(|(key, _)| key.clone())
            .collect();
        for key in expired {
            held.slots.remove(&key);
            held.slot_expiries.remove(&key);
        }
        Ok(removed)
    }

    async fn bind_and_put(
        &self,
        item: &RelayItem,
        proof: &VerifiedProof,
        policy: &RelayPolicy,
    ) -> Result<RelayPutResult, StoreError> {
        let locator = bound_locator(item)?;
        let mut held = self.held();
        let key = (item.kind.clone(), locator);
        if held
            .slot_expiries
            .get(&key)
            .is_some_and(|expires_at| *expires_at <= item.received_at)
        {
            held.slots.remove(&key);
            held.slot_expiries.remove(&key);
        }
        let binding = check_binding(held.slots.get(&key), proof, item, policy);
        let result = held.put(item, policy, binding.as_ref().err().copied(), true);
        if let (RelayPutResult::Stored, Ok(write_pub)) = (result, binding) {
            let binding = SlotBinding {
                kind: item.kind.clone(),
                locator,
                write_pub,
                seq: proof.seq,
                updated_at: item.received_at,
            };
            held.slots.insert(key, binding);
            held.slot_expiries
                .insert((item.kind.clone(), locator), held_expiry(item, policy));
        }
        Ok(result)
    }

    async fn retract_slot(
        &self,
        kind: &str,
        locator: &[u8; 32],
        slot: &str,
        expected_write_pub: &PeerKey,
        seq: u64,
        now: UnixMillis,
    ) -> Result<u64, StoreError> {
        let mut held = self.held();
        let key = (kind.to_owned(), *locator);
        if held
            .slot_expiries
            .get(&key)
            .is_some_and(|expires_at| *expires_at <= now)
        {
            held.slots.remove(&key);
            held.slot_expiries.remove(&key);
            return Ok(0);
        }
        let Some(binding) = held.slots.get_mut(&key) else {
            return Ok(0);
        };
        if expected_write_pub != &binding.write_pub || seq <= binding.seq {
            return Ok(0);
        }
        binding.seq = seq;
        Ok(held.delete(|item| {
            item.kind == kind
                && item.target == RelayTarget::Locator(*locator)
                && item.slot.as_deref() == Some(slot)
        }))
    }

    async fn slot(
        &self,
        kind: &str,
        locator: &[u8; 32],
    ) -> Result<Option<SlotBinding>, StoreError> {
        Ok(self.held().slots.get(&(kind.to_owned(), *locator)).cloned())
    }
}

#[cfg(test)]
mod tests {
    use super::MemoryRelayStore;

    #[tokio::test]
    async fn memory_relay_store_conformance() {
        crate::testing::conformance::relay::run(|| async {
            Box::new(MemoryRelayStore::default()) as _
        })
        .await;
    }
}
