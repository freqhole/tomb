//! the browser binding: bytes in, bytes out, no callbacks. lists cross the boundary as plain
//! strings or length-prefixed byte strings so no js helper crate is needed. an error is thrown as
//! `"<code>: <message>"`, where the code is `SealError::code` (the typed reason a client matches on).

use wasm_bindgen::prelude::*;
use wasm_bindgen::JsCast;

use crate::seal::{Device, DeviceRef, Envelope, Opened, Seal, SealError, Ticket};

#[wasm_bindgen]
extern "C" {
    #[derive(Clone)]
    #[wasm_bindgen(typescript_type = "Uint8Array | null")]
    pub type NullableCommit;

    #[wasm_bindgen(js_name = Uint8Array)]
    type Uint8Array;

    #[wasm_bindgen(constructor, js_class = Uint8Array)]
    fn new(bytes: &[u8]) -> Uint8Array;
}

fn fail(error: SealError) -> JsError {
    JsError::new(&format!("{}: {}", error.code(), error))
}

fn unpack(packed: &[u8]) -> Result<Vec<Vec<u8>>, SealError> {
    let mut rest = packed;
    let mut parts = Vec::new();
    while !rest.is_empty() {
        let (len, tail) = rest
            .split_at_checked(4)
            .ok_or(SealError::MalformedEnvelope)?;
        let (part, tail) = tail
            .split_at_checked(u32::from_be_bytes(len.try_into().expect("four bytes")) as usize)
            .ok_or(SealError::MalformedEnvelope)?;
        parts.push(part.to_vec());
        rest = tail;
    }
    Ok(parts)
}

/// the result of opening an envelope. `kind` is `message`, `commit`, `joined` or `removed`.
#[wasm_bindgen(getter_with_clone)]
pub struct OpenedEnvelope {
    pub kind: String,
    pub thread: Vec<u8>,
    pub content_type: String,
    pub bytes: Vec<u8>,
    /// `identity|device` of the sender of a message.
    pub sender: String,
    pub epoch: f64,
    pub suite: String,
}

/// the commit goes to existing members, or is null when the creator is alone; the welcome goes
/// to the added devices.
#[wasm_bindgen(getter_with_clone)]
pub struct AddedDevices {
    pub commit: NullableCommit,
    pub welcome: Vec<u8>,
}

/// the sans-io manager behind the json boundary of contracts 7: `new SealManager(json)` with
/// `{ state?, me: { seed, identity }, options?, rng_seed? }`, then `call(method, input_json)`
/// returns json (`Effects`, or the view of `snapshot` / `pending_devices`).
#[wasm_bindgen]
pub struct SealManager(Seal);

#[wasm_bindgen]
impl SealManager {
    #[wasm_bindgen(constructor)]
    pub fn new(input: &str) -> Result<SealManager, JsError> {
        Seal::from_json(input).map(SealManager).map_err(fail)
    }

    pub fn call(&mut self, method: &str, input: &str) -> String {
        self.0.call(method, input)
    }
}

#[wasm_bindgen]
pub struct SealDevice(Device);

#[wasm_bindgen]
impl SealDevice {
    #[wasm_bindgen(constructor)]
    pub fn new(seed: &[u8], identity: &str) -> Result<SealDevice, JsError> {
        let seed: [u8; 32] = seed
            .try_into()
            .map_err(|_| JsError::new("a device key seed is 32 bytes"))?;
        Device::from_seed(&seed, identity)
            .map(SealDevice)
            .map_err(fail)
    }

    /// `identity|device`.
    pub fn device(&self) -> String {
        self.0.device_ref().to_wire()
    }

    pub fn export_state(&self) -> Vec<u8> {
        self.0.export_state()
    }

    pub fn import_state(&self, state: &[u8]) -> Result<(), JsError> {
        self.0.import_state(state).map_err(fail)
    }

    /// a ticket whose lifetime starts at `now` (milliseconds).
    pub fn ticket(&self, suite: &str, now: f64) -> Result<Vec<u8>, JsError> {
        self.0
            .ticket(suite, now as u64)
            .map(|ticket| ticket.to_bytes())
            .map_err(fail)
    }

    pub fn create_thread(&self, suite: &str, thread: &[u8], now: f64) -> Result<(), JsError> {
        self.0
            .create_thread(suite, thread, now as u64)
            .map_err(fail)
    }

    /// the suite of a thread this device holds, or nothing.
    pub fn thread_suite(&self, thread: &[u8]) -> Option<String> {
        self.0.thread_meta(thread).map(|meta| meta.suite)
    }

    /// `tickets` is each ticket as a 4 byte big endian length and its bytes, one after another;
    /// `allowed` is `identity|device` lines; the tickets' lifetimes are checked against `now`.
    pub fn add_devices(
        &self,
        thread: &[u8],
        tickets: &[u8],
        allowed: &str,
        now: f64,
    ) -> Result<AddedDevices, JsError> {
        let tickets = unpack(tickets)
            .and_then(|parts| {
                parts
                    .iter()
                    .map(|bytes| Ticket::from_bytes(bytes))
                    .collect::<Result<Vec<_>, _>>()
            })
            .map_err(fail)?;
        let added = self
            .0
            .add_devices(
                thread,
                &tickets,
                &DeviceRef::list_from_wire(allowed),
                now as u64,
            )
            .map_err(fail)?;
        Ok(AddedDevices {
            commit: added
                .commit
                .map(|commit| JsValue::from(Uint8Array::new(&commit.to_bytes())))
                .unwrap_or(JsValue::NULL)
                .unchecked_into(),
            welcome: added.welcome.to_bytes(),
        })
    }

    pub fn remove_device(&self, thread: &[u8], device: &str) -> Result<Vec<u8>, JsError> {
        let device = DeviceRef::from_wire(device)
            .ok_or_else(|| JsError::new("a device is identity|device"))?;
        self.0
            .remove_device(thread, &device)
            .map(|envelope| envelope.to_bytes())
            .map_err(fail)
    }

    pub fn rotate(&self, thread: &[u8], now: f64) -> Result<Vec<u8>, JsError> {
        self.0
            .rotate(thread, now as u64)
            .map(|envelope| envelope.to_bytes())
            .map_err(fail)
    }

    pub fn seal(
        &self,
        thread: &[u8],
        content_type: &str,
        bytes: &[u8],
    ) -> Result<Vec<u8>, JsError> {
        self.0
            .seal(thread, content_type, bytes)
            .map(|envelope| envelope.to_bytes())
            .map_err(fail)
    }

    pub fn open(
        &self,
        envelope: &[u8],
        allowed: &str,
        now: f64,
    ) -> Result<OpenedEnvelope, JsError> {
        let envelope = Envelope::from_bytes(envelope).map_err(fail)?;
        let opened = self
            .0
            .open(&envelope, &DeviceRef::list_from_wire(allowed), now as u64)
            .map_err(fail)?;
        let blank = |kind: &str, thread: Vec<u8>| OpenedEnvelope {
            kind: kind.into(),
            thread,
            content_type: String::new(),
            bytes: Vec::new(),
            sender: String::new(),
            epoch: 0.0,
            suite: String::new(),
        };
        Ok(match opened {
            Opened::Message {
                thread,
                content_type,
                bytes,
                sender,
            } => OpenedEnvelope {
                content_type,
                bytes,
                sender: sender.to_wire(),
                ..blank("message", thread)
            },
            Opened::Commit { thread, epoch } => OpenedEnvelope {
                epoch: epoch as f64,
                ..blank("commit", thread)
            },
            Opened::Joined { thread, suite } => OpenedEnvelope {
                suite,
                ..blank("joined", thread)
            },
            Opened::Removed { thread } => blank("removed", thread),
        })
    }
}
