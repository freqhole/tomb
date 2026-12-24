//! shared test helpers: a small cast of devices and the conformance suite every [`SealStore`]
//! adapter runs.

use super::{Device, DeviceRef, SealStore};

pub fn device(seed_byte: u8, identity: &str) -> Device {
    Device::from_seed(&[seed_byte; 32], identity).expect("device")
}

pub fn allowed(devices: &[&Device]) -> Vec<DeviceRef> {
    devices
        .iter()
        .map(|device| device.device_ref().clone())
        .collect()
}

/// every store adapter must pass this.
pub fn run_store_suite(store: &impl SealStore) {
    assert_eq!(store.load("a"), None, "an unknown device has no state");
    store.save("a", vec![1, 2, 3]);
    store.save("b", vec![9]);
    assert_eq!(store.load("a"), Some(vec![1, 2, 3]));
    store.save("a", vec![4]);
    assert_eq!(
        store.load("a"),
        Some(vec![4]),
        "a save replaces the previous snapshot"
    );
    store.delete("a");
    assert_eq!(store.load("a"), None, "a deleted snapshot is gone");
    assert_eq!(
        store.load("b"),
        Some(vec![9]),
        "deleting one device leaves the others"
    );
}
