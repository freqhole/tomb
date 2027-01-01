//! shared test helpers: a small cast of devices.

use super::{Device, DeviceRef};

pub fn device(seed_byte: u8, identity: &str) -> Device {
    Device::from_seed(&[seed_byte; 32], identity).expect("device")
}

pub fn allowed(devices: &[&Device]) -> Vec<DeviceRef> {
    devices
        .iter()
        .map(|device| device.device_ref().clone())
        .collect()
}
