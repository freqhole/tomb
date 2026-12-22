use crate::protocol::{CodecError, FriendzMessage};
use serde::Serialize;

const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;

pub(super) fn encode(message: &impl Serialize) -> Result<Vec<u8>, CodecError> {
    let frame = serde_json::to_vec(message)?;
    check_size(&frame)?;
    Ok(frame)
}

pub(super) fn decode(frame: &[u8]) -> Result<FriendzMessage, CodecError> {
    check_size(frame)?;
    Ok(serde_json::from_slice(frame)?)
}

fn check_size(frame: &[u8]) -> Result<(), CodecError> {
    if frame.len() > MAX_FRAME_BYTES {
        return Err(CodecError::MessageTooLarge {
            size: frame.len(),
            max: MAX_FRAME_BYTES,
        });
    }
    Ok(())
}
