//! the credential every device carries in its key packages and leaf nodes (version 1): the
//! identity it belongs to and its device key, which must be the leaf's own signature key. the
//! first byte is the version, so a credential that also carries a binding statement (a separate
//! signing key) can follow without breaking this one.

use openmls::prelude::{BasicCredential, Credential};

use super::error::SealError;
use super::model::{hex, DeviceRef};

const VERSION: u8 = 1;

/// the peer key text of an ed25519 device key.
pub(super) fn device_string(public_key: &[u8]) -> String {
    format!("ed25519-v1:{}", hex(public_key))
}

pub(super) fn encode(device: &DeviceRef) -> Vec<u8> {
    let mut out = vec![VERSION];
    for part in [&device.identity, &device.device] {
        out.extend_from_slice(&(part.len() as u16).to_be_bytes());
        out.extend_from_slice(part.as_bytes());
    }
    out
}

fn decode(bytes: &[u8]) -> Result<DeviceRef, SealError> {
    let (version, mut rest) = bytes.split_first().ok_or(SealError::BadCredential)?;
    if *version != VERSION {
        return Err(SealError::BadCredential);
    }
    let mut parts = Vec::new();
    for _ in 0..2 {
        let (len, tail) = rest.split_at_checked(2).ok_or(SealError::BadCredential)?;
        let (part, tail) = tail
            .split_at_checked(u16::from_be_bytes([len[0], len[1]]) as usize)
            .ok_or(SealError::BadCredential)?;
        parts.push(String::from_utf8(part.to_vec()).map_err(|_| SealError::BadCredential)?);
        rest = tail;
    }
    match (parts.pop(), parts.pop(), rest.is_empty()) {
        (Some(device), Some(identity), true) => Ok(DeviceRef::new(identity, device)),
        _ => Err(SealError::BadCredential),
    }
}

/// the device a credential names, checked against the leaf signature key it came with.
pub(super) fn device_of(
    credential: &Credential,
    signature_key: &[u8],
) -> Result<DeviceRef, SealError> {
    let basic =
        BasicCredential::try_from(credential.clone()).map_err(|_| SealError::BadCredential)?;
    let device = decode(basic.identity())?;
    if device.device != device_string(signature_key) {
        return Err(SealError::BadCredential);
    }
    Ok(device)
}

/// as `device_of`, and the device must be in the allowed list (derived by the caller from the
/// device log); anything else fails closed.
pub(super) fn check(
    credential: &Credential,
    signature_key: &[u8],
    allowed: &[DeviceRef],
) -> Result<DeviceRef, SealError> {
    let device = device_of(credential, signature_key)?;
    if !allowed.contains(&device) {
        return Err(SealError::NotAllowed {
            device: device.device,
        });
    }
    Ok(device)
}
