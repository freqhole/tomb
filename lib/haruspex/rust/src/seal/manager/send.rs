//! `send`: the primary thread with a friend (D9), or a new one (D8, D10), and one sealed message
//! put to every other member.

use std::collections::BTreeSet;

use super::book::{Op, ThreadBook};
use super::types::{Ask, Audience, Effects, Notice, SendOptions, DEFAULT_TTL_MS};
use super::Seal;
use crate::seal::error::SealError;
use crate::seal::model::{hex, unhex, DeviceRef};
use crate::seal::suite;

impl Seal {
    pub(super) fn send_to(
        &mut self,
        to: Audience,
        content_type: &str,
        body: &[u8],
        opts: SendOptions,
        now: u64,
    ) -> Effects {
        // assumption (CHAT): group threads are CHAT-2's; until then a group audience names no
        // thread this manager knows.
        let Audience::Person(peer) = to else {
            return Effects::fail(SealError::UnknownThread);
        };
        let mut effects = Effects::default();
        let thread = match self.primary(&peer) {
            Some(thread) => thread,
            None => match self.create(&peer, now, &mut effects) {
                Some(thread) => thread,
                None => return effects,
            },
        };
        let id = unhex(&thread).unwrap_or_default();
        let sealed = self.device.members(&id).and_then(|members| {
            let mut envelope = self.device.seal(&id, content_type, body)?;
            let state_id = self
                .book
                .threads
                .get(&thread)
                .and_then(|book| book.lineage.last())
                .and_then(|state| unhex(state))
                .and_then(|state| state.try_into().ok())
                .ok_or(SealError::Behind)?;
            envelope.state_ids = vec![state_id];
            Ok((members, envelope))
        });
        match sealed {
            Ok((members, envelope)) => {
                let ttl_ms = opts.ttl_ms.unwrap_or(DEFAULT_TTL_MS);
                self.put_to(&mut effects, &envelope, &members, ttl_ms);
            }
            Err(error) => effects.errors.push(error),
        }
        effects
    }

    /// D8: the leaves are the active devices of both identities with a ticket for the chosen
    /// suite; the suite is the first preferred one every ticket holder has, else the one most of
    /// them have (`SuiteDowngraded` when it is not the current one, refused under `require_suite`).
    fn create(&mut self, peer: &str, now: u64, effects: &mut Effects) -> Option<String> {
        let candidates: Vec<DeviceRef> = [self.me.identity.clone(), peer.to_string()]
            .into_iter()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .flat_map(|identity| {
                self.active(&identity)
                    .into_iter()
                    .map(move |device| DeviceRef::new(&identity, device))
            })
            .filter(|device| *device != self.me)
            .collect();
        let mut preferred = vec![self.options.current_suite.clone()];
        for suite in &self.options.tickets.suites {
            if !preferred.contains(suite) {
                preferred.push(suite.clone());
            }
        }
        preferred.retain(|suite| suite::creatable(suite).is_ok());
        let covered = |suite: &str| -> Vec<DeviceRef> {
            candidates
                .iter()
                .filter(|device| self.pick_ticket(&device.device, suite, now).is_some())
                .cloned()
                .collect()
        };
        let holders: BTreeSet<DeviceRef> = preferred.iter().flat_map(|s| covered(s)).collect();
        let reaches_peer = |leaves: &[DeviceRef]| leaves.iter().any(|d| d.identity == peer);
        let chosen = preferred
            .iter()
            .map(|suite| (suite, covered(suite)))
            .filter(|(_, leaves)| reaches_peer(leaves))
            .find(|(_, leaves)| leaves.len() == holders.len())
            .or_else(|| {
                preferred
                    .iter()
                    .map(|suite| (suite, covered(suite)))
                    .filter(|(_, leaves)| reaches_peer(leaves))
                    .rev()
                    .max_by_key(|(_, leaves)| leaves.len())
            });
        let Some((suite, mut leaves)) = chosen.map(|(suite, leaves)| (suite.clone(), leaves))
        else {
            effects.errors.push(SealError::NoTicket);
            effects.emit.push(Notice::WaitingForDevice {
                identity: peer.to_string(),
            });
            for device in candidates.iter().filter(|d| d.identity == peer) {
                effects.ask_once(Ask::Tickets {
                    device: device.device.clone(),
                });
            }
            return None;
        };
        if let Some(required) = &self.options.require_suite {
            if *required != suite {
                effects.errors.push(SealError::SuiteMismatch {
                    thread: required.clone(),
                    envelope: suite,
                });
                return None;
            }
        }
        leaves.truncate(self.options.max_sealed_leaves.saturating_sub(1));
        let id = match self.random16() {
            Ok(id) => id.to_vec(),
            Err(error) => {
                effects.errors.push(error);
                return None;
            }
        };
        let thread = hex(&id);
        let adds: Vec<_> = leaves
            .iter()
            .filter_map(|device| {
                let ticket = self.pick_ticket(&device.device, &suite, now)?;
                Some((device.clone(), ticket))
            })
            .collect();
        if let Err(error) = self.device.create_thread(&suite, &id, now) {
            effects.errors.push(error);
            return None;
        }
        self.book
            .threads
            .insert(thread.clone(), ThreadBook::new(peer));
        let op = Op::Change {
            adds: leaves.iter().map(|device| device.device.clone()).collect(),
            removes: Vec::new(),
        };
        // the creator is alone in the new group: the commit is merged at once
        if !self.commit(&thread, op, adds, Vec::new(), now, effects) {
            self.book.threads.remove(&thread);
            let _ = self.device.forget(&id);
            return None;
        }
        effects.emit.push(Notice::ThreadReady {
            thread: thread.clone(),
            peer: peer.to_string(),
            suite: suite.clone(),
        });
        if suite != self.options.current_suite {
            effects.emit.push(Notice::SuiteDowngraded {
                thread: thread.clone(),
                suite,
                current: self.options.current_suite.clone(),
            });
        }
        for device in candidates.iter().filter(|d| !leaves.contains(d)) {
            effects.ask_once(Ask::Tickets {
                device: device.device.clone(),
            });
            effects.emit_once(Notice::DevicePending {
                thread: thread.clone(),
                device: device.device.clone(),
            });
        }
        Some(thread)
    }
}
