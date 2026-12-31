//! the json boundary of contracts 7: `call(method, input)` with json in and json out, the same
//! path the wasm layer and the shared scenarios use. a bad input is an `Effects` with a typed
//! `malformed_envelope` error, never a panic.

use std::collections::BTreeSet;

use serde::de::DeserializeOwned;
use serde::Deserialize;

use super::types::{
    b64, AckResult, AllowedDevices, Audience, DeviceKey, DeviceSeed, Effects, HeldItem,
    IdentityKey, OutId, SealOptions, SealRng, SendOptions, TicketBundle,
};
use super::Seal;
use crate::seal::error::SealError;

#[derive(Deserialize)]
struct New {
    #[serde(default, with = "b64_option")]
    state: Option<Vec<u8>>,
    me: DeviceSeed,
    #[serde(default)]
    options: SealOptions,
    /// a test seed for the manager's own randomness; the crypto provider's otherwise.
    #[serde(default, with = "b64_option")]
    rng_seed: Option<Vec<u8>>,
}

#[derive(Deserialize)]
struct OnDevices {
    identity: IdentityKey,
    active: BTreeSet<DeviceKey>,
    now: u64,
}

#[derive(Deserialize)]
struct OnTickets {
    bundle: TicketBundle,
    allowed: AllowedDevices,
    now: u64,
}

#[derive(Deserialize)]
struct Send {
    to: Audience,
    content_type: String,
    #[serde(with = "b64")]
    body: Vec<u8>,
    #[serde(default)]
    opts: SendOptions,
    now: u64,
}

#[derive(Deserialize)]
struct OnItems {
    items: Vec<HeldItem>,
    allowed: AllowedDevices,
    now: u64,
}

#[derive(Deserialize)]
struct OnAck {
    out: OutId,
    result: AckResult,
    now: u64,
}

#[derive(Deserialize)]
struct Tick {
    now: u64,
}

#[derive(Deserialize)]
struct Issue {
    device: DeviceKey,
    now: u64,
}

#[derive(Deserialize)]
struct Pending {
    thread: String,
}

impl Seal {
    /// `{ state?, me: { seed, identity }, options?, rng_seed? }`, bytes as base64url.
    pub fn from_json(input: &str) -> Result<Seal, SealError> {
        let new: New = serde_json::from_str(input).map_err(|_| SealError::MalformedEnvelope)?;
        let rng = match new.rng_seed {
            Some(seed) => {
                SealRng::Seeded(seed.try_into().map_err(|_| SealError::MalformedEnvelope)?)
            }
            None => SealRng::Provider,
        };
        Seal::new(new.state, new.me, new.options, rng)
    }

    /// runs one manager method on a json input and returns its json output: `Effects` for the
    /// methods of contracts 6.1, `SealView` for `snapshot`, a list for `pending_devices`, a
    /// `TicketBundle` for `bundle` (the shared one; `issue` answers effects whose publish ask
    /// is the bundle for one device).
    pub fn call(&mut self, method: &str, input: &str) -> String {
        let result = match method {
            "on_devices" => parse(input)
                .map(|i: OnDevices| effects_json(self.on_devices(&i.identity, &i.active, i.now))),
            "on_tickets" => parse(input)
                .map(|i: OnTickets| effects_json(self.on_tickets(i.bundle, &i.allowed, i.now))),
            "send" => parse(input).map(|i: Send| {
                effects_json(self.send(i.to, &i.content_type, &i.body, i.opts, i.now))
            }),
            "on_items" => parse(input)
                .map(|i: OnItems| effects_json(self.on_items(i.items, &i.allowed, i.now))),
            "on_ack" => {
                parse(input).map(|i: OnAck| effects_json(self.on_ack(i.out, i.result, i.now)))
            }
            "tick" => parse(input).map(|i: Tick| effects_json(self.tick(i.now))),
            "issue" => parse(input).map(|i: Issue| effects_json(self.issue(&i.device, i.now))),
            "bundle" => parse(input).map(|i: Tick| to_json(&self.bundle(i.now))),
            "snapshot" => Ok(to_json(&self.snapshot())),
            "pending_devices" => {
                parse(input).map(|i: Pending| to_json(&self.pending_devices(&i.thread)))
            }
            _ => Err(SealError::MalformedEnvelope),
        };
        result.unwrap_or_else(|error| effects_json(Effects::fail(error)))
    }
}

fn parse<T: DeserializeOwned>(input: &str) -> Result<T, SealError> {
    serde_json::from_str(input).map_err(|_| SealError::MalformedEnvelope)
}

fn to_json<T: serde::Serialize>(value: &T) -> String {
    serde_json::to_string(value).expect("manager outputs always serialize")
}

fn effects_json(effects: Effects) -> String {
    to_json(&effects)
}

mod b64_option {
    use serde::{Deserialize, Deserializer};

    pub fn deserialize<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<Vec<u8>>, D::Error> {
        match Option::<String>::deserialize(deserializer)? {
            Some(text) => super::super::types::base64url_decode(&text)
                .map(Some)
                .ok_or_else(|| serde::de::Error::custom("bad base64url")),
            None => Ok(None),
        }
    }
}
