//! where a device's sealed state is kept between runs: one opaque snapshot per device, written
//! after every operation that changes it. adapters: memory here; sqlite and indexeddb later,
//! behind the conformance suite in `testing`. the snapshot holds private keys and must be deleted
//! for real when the library deletes key material (that is how forward secrecy survives a restart).

use std::collections::HashMap;
use std::sync::Mutex;

pub trait SealStore: Send + Sync {
    fn load(&self, device: &str) -> Option<Vec<u8>>;
    fn save(&self, device: &str, state: Vec<u8>);
    fn delete(&self, device: &str);
}

#[derive(Default)]
pub struct MemorySealStore(Mutex<HashMap<String, Vec<u8>>>);

impl MemorySealStore {
    pub fn new() -> Self {
        Self::default()
    }
}

impl SealStore for MemorySealStore {
    fn load(&self, device: &str) -> Option<Vec<u8>> {
        self.0.lock().expect("store lock").get(device).cloned()
    }

    fn save(&self, device: &str, state: Vec<u8>) {
        self.0
            .lock()
            .expect("store lock")
            .insert(device.to_string(), state);
    }

    fn delete(&self, device: &str) {
        self.0.lock().expect("store lock").remove(device);
    }
}
