//! seal ticket bundles on friend messages (plan 2.3, contracts 3.4): which tickets ride inline
//! within a carrier's cap, and the carrier check on receipt. the bundles stay opaque json here
//! (only the seal manager parses a ticket), so a build without the `seal` feature carries them
//! unchanged. the twin of ts `social/request/tickets.ts`.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// the bytes the inline `tickets` of a friend request or accept may take: the friend relay kinds'
/// payload cap, so what rides directly can also ride a relay.
pub const FRIEND_TICKETS_MAX_BYTES: usize = 16 * 1024;
/// the bundles one carrier may hold; more are refused as malformed.
pub const MAX_TICKET_BUNDLES: usize = 16;

const TICKET_BUNDLE_VERSION: u64 = 1;

fn tickets_of(bundle: &Value) -> Option<&Vec<Value>> {
    bundle.as_object()?.get("tickets")?.as_array()
}

fn suite_of(ticket: &Value) -> Option<&str> {
    ticket.get("suite")?.as_str()
}

fn is_last_resort(ticket: &Value) -> bool {
    ticket.get("kind").and_then(Value::as_str) == Some("last_resort")
}

fn with_tickets(bundle: &Value, tickets: Vec<Value>) -> Value {
    let mut out: Map<String, Value> = bundle.as_object().cloned().unwrap_or_default();
    out.insert("tickets".to_owned(), Value::Array(tickets));
    Value::Object(out)
}

fn serialized_len(bundles: &[Value]) -> usize {
    serde_json::to_vec(bundles).map_or(usize::MAX, |bytes| bytes.len())
}

/// the tickets of `bundles` that fit in `room` bytes of serialized json, in priority order: the
/// current suite first (when given), then the other suites in order of first appearance; within
/// a suite one ticket per device before any device gets a second, normal tickets before the last
/// resort. a bundle with no ticket inlined is left out, the rest follows by the direct exchange.
/// assumption (CHAT): normal before last resort within a device's suite (contracts 3.4 leaves
/// the order open; the receiver uses a last resort only when the others are gone).
pub fn inline_tickets(bundles: &[Value], current_suite: Option<&str>, room: usize) -> Vec<Value> {
    let carried: Vec<(&Value, &Vec<Value>)> = bundles
        .iter()
        .filter_map(|bundle| tickets_of(bundle).map(|tickets| (bundle, tickets)))
        .take(MAX_TICKET_BUNDLES)
        .collect();
    let mut suites: Vec<&str> = current_suite.into_iter().collect();
    for ticket in carried.iter().flat_map(|(_, tickets)| tickets.iter()) {
        if let Some(suite) = suite_of(ticket) {
            if !suites.contains(&suite) {
                suites.push(suite);
            }
        }
    }
    let mut chosen: Vec<Vec<Value>> = vec![Vec::new(); carried.len()];
    let output = |chosen: &[Vec<Value>]| -> Vec<Value> {
        carried
            .iter()
            .zip(chosen)
            .filter(|(_, tickets)| !tickets.is_empty())
            .map(|((bundle, _), tickets)| with_tickets(bundle, tickets.clone()))
            .collect()
    };
    for suite in suites {
        let queues: Vec<Vec<&Value>> = carried
            .iter()
            .map(|(_, tickets)| {
                let mut queue: Vec<&Value> = tickets
                    .iter()
                    .filter(|ticket| suite_of(ticket) == Some(suite))
                    .collect();
                queue.sort_by_key(|ticket| is_last_resort(ticket));
                queue
            })
            .collect();
        let rounds = queues.iter().map(Vec::len).max().unwrap_or(0);
        for round in 0..rounds {
            for (index, queue) in queues.iter().enumerate() {
                let Some(ticket) = queue.get(round) else {
                    continue;
                };
                chosen[index].push((*ticket).clone());
                if serialized_len(&output(&chosen)) > room {
                    chosen[index].pop();
                }
            }
        }
    }
    output(&chosen)
}

/// the number of tickets in `bundles`.
pub fn ticket_count(bundles: &[Value]) -> usize {
    bundles.iter().filter_map(tickets_of).map(Vec::len).sum()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TicketRefusalReason {
    /// not a version 1 bundle with a device, an identity and well-formed ticket entries.
    Malformed,
    /// the bundle claims an identity other than the sender's.
    WrongIdentity,
    /// the bundle's device is not in the sender's proven device set.
    DeviceNotProven,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TicketRefusal {
    pub index: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device: Option<String>,
    pub reason: TicketRefusalReason,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct CheckedTickets {
    /// the bundles to hand to the seal manager's `on_tickets`, which checks each ticket's
    /// credential (a swapped ticket is `not_allowed`, altered bytes `tampered` or `bad_credential`).
    pub accepted: Vec<Value>,
    pub refused: Vec<TicketRefusal>,
}

fn well_formed(bundle: &Value) -> Option<&str> {
    let object = bundle.as_object()?;
    if object.get("v")?.as_u64()? != TICKET_BUNDLE_VERSION {
        return None;
    }
    object.get("identity")?.as_str()?;
    let device = object.get("device")?.as_str()?;
    let tickets_ok = object.get("tickets")?.as_array()?.iter().all(|ticket| {
        suite_of(ticket).is_some()
            && ticket.get("bytes").and_then(Value::as_str).is_some()
            && matches!(
                ticket.get("kind").and_then(Value::as_str),
                Some("normal" | "last_resort")
            )
    });
    tickets_ok.then_some(device)
}

/// the carrier check of a friend message's `tickets` on receipt: each bundle must be well formed,
/// claim the sender's identity, and name a device in the sender's proven device set (the
/// statement's authority chain proves it). the per-ticket credential check is the manager's.
pub fn check_ticket_bundles(
    tickets: Option<&Value>,
    sender: &str,
    proven_devices: &[String],
) -> CheckedTickets {
    let mut checked = CheckedTickets::default();
    let Some(tickets) = tickets.filter(|value| !value.is_null()) else {
        return checked;
    };
    let Some(bundles) = tickets.as_array() else {
        checked.refused.push(TicketRefusal {
            index: 0,
            device: None,
            reason: TicketRefusalReason::Malformed,
        });
        return checked;
    };
    for (index, bundle) in bundles.iter().enumerate() {
        let device = well_formed(bundle).filter(|_| index < MAX_TICKET_BUNDLES);
        let reason = match device {
            None => Some(TicketRefusalReason::Malformed),
            Some(_) if bundle["identity"].as_str() != Some(sender) => {
                Some(TicketRefusalReason::WrongIdentity)
            }
            Some(device) if !proven_devices.iter().any(|proven| proven == device) => {
                Some(TicketRefusalReason::DeviceNotProven)
            }
            Some(_) => None,
        };
        match reason {
            None => checked.accepted.push(bundle.clone()),
            Some(reason) => checked.refused.push(TicketRefusal {
                index,
                device: device.map(str::to_owned),
                reason,
            }),
        }
    }
    checked
}
