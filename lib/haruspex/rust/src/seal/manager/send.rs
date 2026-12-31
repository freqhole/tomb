//! `send`: the primary thread with a friend (D9), or a new one (D8, D10), and one sealed message
//! put to every other member.

use std::collections::BTreeSet;

use super::book::{Op, SentMessage, ThreadBook, MAX_SENT_BYTES_PER_THREAD, MAX_SENT_PER_THREAD};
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
                let state_id = hex(&envelope.state_ids[0]);
                self.remember_sent(&thread, &state_id, content_type, body, now);
                self.put_to(&mut effects, &envelope, &members, ttl_ms);
            }
            Err(error) => effects.errors.push(error),
        }
        effects
    }

    fn remember_sent(
        &mut self,
        thread: &str,
        state_id: &str,
        content_type: &str,
        body: &[u8],
        now: u64,
    ) {
        if content_type.len() + body.len() > MAX_SENT_BYTES_PER_THREAD {
            return;
        }
        self.book.sent.push(SentMessage {
            thread: thread.to_string(),
            state_id: state_id.to_string(),
            content_type: content_type.to_string(),
            body: body.to_vec(),
            at: now,
            sealed_at: None,
        });
        loop {
            let count = self
                .book
                .sent
                .iter()
                .filter(|sent| sent.thread == thread)
                .count();
            let bytes = self
                .book
                .sent
                .iter()
                .filter(|sent| sent.thread == thread)
                .map(|sent| sent.content_type.len() + sent.body.len())
                .sum::<usize>();
            if count <= MAX_SENT_PER_THREAD && bytes <= MAX_SENT_BYTES_PER_THREAD {
                break;
            }
            let Some(oldest) = self.book.sent.iter().position(|sent| sent.thread == thread) else {
                break;
            };
            self.book.sent.remove(oldest);
        }
    }

    /// R8: re-seal every retained message whose state or thread was discarded.
    pub(super) fn resend_sent(&mut self, now: u64, effects: &mut Effects) {
        self.book
            .sent
            .retain(|sent| sent.at.saturating_add(self.options.intents.revert_ms) > now);
        let due: Vec<usize> = self
            .book
            .sent
            .iter()
            .enumerate()
            .filter_map(|(index, sent)| {
                let source = self.book.threads.get(&sent.thread);
                let peer = source.map(|book| book.peer.as_str())?;
                let primary = self.primary(peer)?;
                let discarded = source
                    .is_none_or(|book| book.archived || !book.lineage.contains(&sent.state_id));
                (discarded || primary != sent.thread).then_some(index)
            })
            .collect();
        for index in due {
            let message = self.book.sent[index].clone();
            let Some(peer) = self
                .book
                .threads
                .get(&message.thread)
                .map(|book| book.peer.clone())
            else {
                continue;
            };
            let Some(primary) = self.primary(&peer) else {
                continue;
            };
            let Some(book) = self
                .book
                .threads
                .get(&primary)
                .filter(|book| !book.archived && book.behind_since.is_none())
            else {
                continue;
            };
            let Some(state_id) = book.lineage.last().cloned() else {
                continue;
            };
            let Some(state_id) = unhex(&state_id).and_then(|state| state.try_into().ok()) else {
                effects.errors.push(SealError::MalformedEnvelope);
                continue;
            };
            let Some(thread_id) = unhex(&primary) else {
                continue;
            };
            let Ok(members) = self.device.members(&thread_id) else {
                continue;
            };
            // D48: only the devices that were in the thread (or the one it moves from) when the
            // message was last sealed get it again; one added since gets no earlier history
            let sealed = message.sealed_at.unwrap_or(message.at);
            let was_in = |thread: &str, device: &str| {
                self.book
                    .threads
                    .get(thread)
                    .and_then(|book| book.joined.get(device))
                    .is_some_and(|joined| *joined <= sealed)
            };
            let count = members.len();
            let members: Vec<DeviceRef> = members
                .into_iter()
                .filter(|member| {
                    was_in(&primary, &member.device) || was_in(&message.thread, &member.device)
                })
                .collect();
            // the seal time stays put unless a move reached every member: then the newest join
            // in the new thread, so a later re-add sends it again only to those who got it here
            let joins = self.book.threads.get(&primary).map(|book| &book.joined);
            let sealed_at = match joins {
                Some(joins) if primary != message.thread && members.len() == count => members
                    .iter()
                    .map(|member| joins.get(&member.device).copied())
                    .collect::<Option<Vec<u64>>>()
                    .and_then(|times| times.into_iter().max())
                    .or(message.sealed_at),
                _ => message.sealed_at,
            };
            let mut envelope =
                match self
                    .device
                    .seal(&thread_id, &message.content_type, &message.body)
                {
                    Ok(envelope) => envelope,
                    Err(SealError::Behind) => continue,
                    Err(error) => {
                        effects.errors.push(error);
                        continue;
                    }
                };
            envelope.state_ids = vec![state_id];
            self.put_to(effects, &envelope, &members, DEFAULT_TTL_MS);
            self.book.sent[index].thread = primary;
            self.book.sent[index].state_id = hex(&state_id);
            self.book.sent[index].sealed_at = sealed_at;
        }
    }

    /// R5 with R8: a device added again lost what was sealed to it before (it fell behind or lost
    /// its state), so the thread's retained messages are sealed again for it alone, after the
    /// re-add merged. D48: only those sealed at or after the device first joined the thread; a
    /// device with no join time gets none. a copy it already read is a duplicate the chat layer
    /// drops by id.
    pub(super) fn resend_to(&mut self, thread: &str, device: &str, effects: &mut Effects) {
        let Some(thread_id) = unhex(thread) else {
            return;
        };
        let Some((state_id, joined)) = self.book.threads.get(thread).and_then(|book| {
            let state = unhex(book.lineage.last()?)?;
            Some((<[u8; 32]>::try_from(state).ok()?, *book.joined.get(device)?))
        }) else {
            return;
        };
        let Some(target) = self
            .device
            .members(&thread_id)
            .ok()
            .and_then(|members| members.into_iter().find(|member| member.device == device))
        else {
            return;
        };
        let retained: Vec<SentMessage> = self
            .book
            .sent
            .iter()
            .filter(|sent| sent.thread == thread && sent.sealed_at.unwrap_or(sent.at) >= joined)
            .cloned()
            .collect();
        for message in retained {
            let mut envelope =
                match self
                    .device
                    .seal(&thread_id, &message.content_type, &message.body)
                {
                    Ok(envelope) => envelope,
                    Err(error) => {
                        effects.errors.push(error);
                        return;
                    }
                };
            envelope.state_ids = vec![state_id];
            self.put_to(
                effects,
                &envelope,
                std::slice::from_ref(&target),
                DEFAULT_TTL_MS,
            );
        }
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
