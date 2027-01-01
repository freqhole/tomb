//! mutual friends on requests ("also knows fritzi"), the pure part: the requester's lookup ticket,
//! a friend's answer to a query and the asker's batches. a hand-written twin of ts
//! `social/friend/mutuals.ts`; both check `fixtures/social/mutuals-ticket.json`. no clock,
//! randomness or io here: time, random bytes, keys and device lists are parameters.

use std::collections::HashMap;

use serde_json::json;

use crate::identity::signing::{base64url_decode, base64url_encode, verify_signature, Signature};
use crate::identity::PeerKey;
pub(crate) use crate::protocol::kinds::mutuals::{MutualsTicket, MUTUALS_BATCH};

/// the ext key a ticket rides under, on an app knock and on a direct friend request.
pub(crate) const MUTUALS_TICKET_KEY: &str = "haruspex.mutuals";
/// the profile ext namespace that carries the mutuals key, to accepted friends only.
pub(crate) const MUTUALS_KEY_NAMESPACE: &str = "haruspex.mutuals-key";
pub(crate) const MUTUALS_TICKET_MAX_MS: u64 = 7 * 24 * 60 * 60 * 1000;
/// items a friend answers per asking friend per hour, dummies included.
pub(crate) const MUTUALS_HOURLY_ITEMS: u64 = 64;
pub(crate) const MUTUALS_WINDOW_MS: u64 = 60 * 60 * 1000;
/// pending requests the asker considers, oldest first, one per requester.
pub(crate) const MUTUALS_MAX_PENDING: usize = 64;
pub(crate) const DUMMY_TICKET_BYTES: usize = 116;

const HANDLE_DOMAIN: &[u8] = b"haruspex mutuals handle v1";
const TICKET_DOMAIN: &str = "haruspex mutuals ticket v1";
// a well-formed key nobody here holds (the rfc 8032 test 1 public key): an item that matched no
// friend is checked against it, so a miss costs one signature check like a match.
const DUMMY_KEY: &str =
    "ed25519-v1:d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";

/// a mutuals key as stored and sent: base64url of 32 bytes.
pub(crate) fn read_key(text: &str) -> Option<[u8; 32]> {
    base64url_decode(text)?.try_into().ok()
}

pub(crate) fn key_text(key: &[u8; 32]) -> String {
    base64url_encode(key)
}

/// blake3 keyed by the mutuals key over the handle domain and the nonce.
pub(crate) fn mutuals_handle(key: &[u8; 32], nonce: &[u8]) -> [u8; 32] {
    let mut hasher = blake3::Hasher::new_keyed(key);
    hasher.update(HANDLE_DOMAIN);
    hasher.update(nonce);
    *hasher.finalize().as_bytes()
}

/// rfc 8785 bytes the sending device signs; `nonce` is the ticket's base64url text.
pub(crate) fn ticket_signing_bytes(
    audience: &PeerKey,
    requester: &PeerKey,
    nonce: &str,
    exp: u64,
) -> Vec<u8> {
    crate::record::canonical_json(&json!({
        "domain": TICKET_DOMAIN,
        "audience": audience,
        "requester": requester,
        "nonce": nonce,
        "exp": exp,
    }))
    .expect("a ticket statement always serializes")
    .into_bytes()
}

/// a fresh ticket for one request to `audience`; `exp` is capped at seven days from `now`.
pub(crate) fn create_ticket<E>(
    key: &[u8; 32],
    nonce: &[u8; 16],
    audience: &PeerKey,
    requester: &PeerKey,
    now: u64,
    exp: Option<u64>,
    sign: impl FnOnce(&[u8]) -> Result<Signature, E>,
) -> Result<MutualsTicket, E> {
    let text = base64url_encode(nonce);
    let exp = exp
        .unwrap_or(u64::MAX)
        .min(now.saturating_add(MUTUALS_TICKET_MAX_MS));
    let sig = sign(&ticket_signing_bytes(audience, requester, &text, exp))?;
    Ok(MutualsTicket {
        v: 1,
        nonce: text,
        handle: base64url_encode(&mutuals_handle(key, nonce)),
        exp,
        sig,
    })
}

/// a ticket-shaped dummy from random bytes (16 + 32 + 64 + 4), alike in size and form to a real one.
pub(crate) fn dummy_ticket(random: &[u8; DUMMY_TICKET_BYTES], now: u64) -> MutualsTicket {
    let spread = u32::from_be_bytes(random[112..116].try_into().unwrap());
    MutualsTicket {
        v: 1,
        nonce: base64url_encode(&random[..16]),
        handle: base64url_encode(&random[16..48]),
        exp: now + 1 + u64::from(spread) % MUTUALS_TICKET_MAX_MS,
        sig: Signature {
            suite: crate::identity::signing::ED25519_V1.to_owned(),
            value: base64url_encode(&random[48..112]),
        },
    }
}

/// a friend who may be the requester behind a ticket: their current key and live devices.
pub(crate) struct MutualsCandidate {
    pub identity: PeerKey,
    pub key: [u8; 32],
    pub devices: Vec<PeerKey>,
}

fn equal_bytes(left: &[u8], right: &[u8]) -> bool {
    left.len() == right.len()
        && left
            .iter()
            .zip(right)
            .fold(0u8, |diff, (a, b)| diff | (a ^ b))
            == 0
}

/// the answer to one query from `asker`: true only where an accepted friend other than the asker
/// holds the key behind the handle, one of their live devices signed the ticket for this asker,
/// and `now < exp <= now + 7 days`. every candidate key is tried and at least one signature is
/// checked per item, so a miss costs about what a match does.
pub(crate) fn answer_items(
    asker: &PeerKey,
    items: &[MutualsTicket],
    candidates: &[MutualsCandidate],
    now: u64,
) -> Vec<bool> {
    let dummy = PeerKey::parse(DUMMY_KEY).expect("the dummy key parses");
    items
        .iter()
        .map(|item| {
            let nonce = base64url_decode(&item.nonce);
            let handle = base64url_decode(&item.handle);
            let mut matched: Option<&MutualsCandidate> = None;
            for candidate in candidates {
                if let (Some(nonce), Some(handle)) = (&nonce, &handle) {
                    if &candidate.identity != asker
                        && equal_bytes(&mutuals_handle(&candidate.key, nonce), handle)
                    {
                        matched = matched.or(Some(candidate));
                    }
                }
            }
            let fresh = now < item.exp && item.exp <= now.saturating_add(MUTUALS_TICKET_MAX_MS);
            let requester = matched.map_or(&dummy, |candidate| &candidate.identity);
            let bytes = ticket_signing_bytes(asker, requester, &item.nonce, item.exp);
            let devices = match matched {
                Some(candidate) if !candidate.devices.is_empty() => candidate.devices.as_slice(),
                _ => std::slice::from_ref(&dummy),
            };
            let signed = devices
                .iter()
                .any(|device| verify_signature(device, &bytes, &item.sig) && matched.is_some());
            signed && fresh
        })
        .collect()
}

/// the hourly item budget per asking friend; past it every item of a query is false.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct MutualsWindow {
    pub start: u64,
    pub used: u64,
}

pub(crate) fn spend(window: Option<MutualsWindow>, now: u64) -> (bool, MutualsWindow) {
    let current = window
        .filter(|window| now >= window.start && now - window.start < MUTUALS_WINDOW_MS)
        .unwrap_or(MutualsWindow {
            start: now,
            used: 0,
        });
    let used = current.used + MUTUALS_BATCH as u64;
    (
        used <= MUTUALS_HOURLY_ITEMS,
        MutualsWindow {
            start: current.start,
            used,
        },
    )
}

/// a pending request the asker could look up.
#[derive(Debug, Clone)]
pub(crate) struct MutualsPending {
    pub id: String,
    pub from: PeerKey,
    pub received_at: u64,
    pub ticket: MutualsTicket,
}

/// at most one ticket per requester (the newest) and at most 64 requests, oldest first, unexpired.
pub(crate) fn lookup_set(pending: Vec<MutualsPending>, now: u64) -> Vec<MutualsPending> {
    let mut newest: HashMap<PeerKey, MutualsPending> = HashMap::new();
    for request in pending {
        if request.ticket.exp <= now {
            continue;
        }
        let replace = newest
            .get(&request.from)
            .is_none_or(|held| (held.received_at, &held.id) < (request.received_at, &request.id));
        if replace {
            newest.insert(request.from.clone(), request);
        }
    }
    let mut out: Vec<_> = newest.into_values().collect();
    out.sort_by(|a, b| (a.received_at, &a.id).cmp(&(b.received_at, &b.id)));
    out.truncate(MUTUALS_MAX_PENDING);
    out
}

/// one query's worth: the 16 items and which request each slot is (none for a dummy).
pub(crate) struct MutualsBatch {
    pub items: Vec<MutualsTicket>,
    pub requests: Vec<Option<String>>,
}

/// the batches for one friend: real tickets in 16-item queries, each padded with dummies at
/// `order(batch)` positions; `dummy(i)` makes the i-th dummy.
pub(crate) fn batches(
    requests: &[MutualsPending],
    mut dummy: impl FnMut(usize) -> MutualsTicket,
    mut order: impl FnMut(usize) -> [usize; MUTUALS_BATCH],
) -> Vec<MutualsBatch> {
    let mut made = 0;
    requests
        .chunks(MUTUALS_BATCH)
        .enumerate()
        .map(|(index, chunk)| {
            let slots = order(index);
            let mut items: Vec<_> = (0..MUTUALS_BATCH)
                .map(|_| {
                    made += 1;
                    dummy(made - 1)
                })
                .collect();
            let mut ids = vec![None; MUTUALS_BATCH];
            for (request, slot) in chunk.iter().zip(slots) {
                items[slot] = request.ticket.clone();
                ids[slot] = Some(request.id.clone());
            }
            MutualsBatch {
                items,
                requests: ids,
            }
        })
        .collect()
}

/// a fisher-yates order of the 16 slots from 16 random words.
pub(crate) fn shuffled_slots(random: &[u32; MUTUALS_BATCH]) -> [usize; MUTUALS_BATCH] {
    let mut slots: [usize; MUTUALS_BATCH] = std::array::from_fn(|index| index);
    for index in (1..MUTUALS_BATCH).rev() {
        slots.swap(index, random[index] as usize % (index + 1));
    }
    slots
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::*;
    use crate::identity::signing::Ed25519Signer;

    const FIXTURE: &str = include_str!("../../../fixtures/social/mutuals-ticket.json");

    fn key(value: &Value) -> PeerKey {
        PeerKey::parse(value.as_str().unwrap()).unwrap()
    }

    #[test]
    fn the_ticket_vector_matches() {
        let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
        let seed: [u8; 32] = hex::decode(fixture["deviceSeedHex"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap();
        let signer = Ed25519Signer::from_seed(&seed);
        assert_eq!(signer.key(), &key(&fixture["device"]));
        let mutuals = read_key(fixture["mutualsKey"].as_str().unwrap()).unwrap();
        let nonce: [u8; 16] = base64url_decode(fixture["nonce"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap();
        assert_eq!(
            hex::encode(mutuals_handle(&mutuals, &nonce)),
            fixture["handleHex"].as_str().unwrap()
        );
        let (audience, requester) = (key(&fixture["audience"]), key(&fixture["requester"]));
        let exp = fixture["exp"].as_u64().unwrap();
        assert_eq!(
            ticket_signing_bytes(
                &audience,
                &requester,
                fixture["nonce"].as_str().unwrap(),
                exp
            ),
            fixture["signingBytes"].as_str().unwrap().as_bytes()
        );
        let now = fixture["now"].as_u64().unwrap();
        let ticket = create_ticket(
            &mutuals,
            &nonce,
            &audience,
            &requester,
            now,
            Some(exp),
            |bytes| Ok::<_, ()>(signer.sign(bytes)),
        )
        .unwrap();
        assert_eq!(serde_json::to_value(&ticket).unwrap(), fixture["ticket"]);
        assert_eq!(
            MutualsTicket::read(&fixture["ticket"]),
            Some(ticket.clone())
        );
        let candidates = [MutualsCandidate {
            identity: requester,
            key: mutuals,
            devices: vec![signer.key().clone()],
        }];
        for case in fixture["answers"].as_array().unwrap() {
            let known = answer_items(
                &key(&case["asker"]),
                std::slice::from_ref(&ticket),
                &candidates,
                case["now"].as_u64().unwrap(),
            );
            assert_eq!(
                known,
                [case["known"].as_bool().unwrap()],
                "{}",
                case["name"]
            );
        }
    }

    #[test]
    fn the_hourly_budget_allows_four_queries() {
        let mut window = None;
        let allowed: Vec<_> = (0..5)
            .map(|_| {
                let (allowed, next) = spend(window, 10);
                window = Some(next);
                allowed
            })
            .collect();
        assert_eq!(allowed, [true, true, true, true, false]);
        assert!(spend(window, 10 + MUTUALS_WINDOW_MS).0);
        assert!(spend(window, 9).0);
    }

    #[test]
    fn lookups_keep_the_newest_ticket_per_requester_oldest_first() {
        let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
        let ticket = MutualsTicket::read(&fixture["ticket"]).unwrap();
        let (a, b) = (key(&fixture["audience"]), key(&fixture["requester"]));
        let pending = |id: &str, from: &PeerKey, received_at, exp| MutualsPending {
            id: id.to_owned(),
            from: from.clone(),
            received_at,
            ticket: MutualsTicket {
                exp,
                ..ticket.clone()
            },
        };
        let set = lookup_set(
            vec![
                pending("1", &a, 5, 100),
                pending("2", &a, 7, 100),
                pending("3", &b, 6, 100),
                pending("4", &b, 9, 50),
            ],
            50,
        );
        let ids: Vec<_> = set.iter().map(|request| request.id.as_str()).collect();
        assert_eq!(ids, ["3", "2"]);
    }
}
