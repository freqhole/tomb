//! the device link ceremony: the short code, the six link messages behind the `device-link` feature
//! and the pure state machine both sides step through. the peer core owns transport and storage.

mod code;
mod machine;
mod messages;
mod offer;
mod state;
mod words;

pub use code::{link_code, LINK_CODE_DOMAIN};
pub use machine::{step_existing_device, step_new_device, TRANSFER_TIMEOUT_MS};
pub use messages::{
    LinkBundle, LinkFailure, LinkMessage, DEVICE_LINK_FEATURE, DEVICE_LINK_VERSION, LINK_KINDS,
    MAX_BUNDLE_BYTES, MAX_BUNDLE_EDGES, MAX_LINK_OPS,
};
#[cfg(feature = "test-utils")]
pub(crate) use offer::encode_offer;
pub(crate) use offer::parse_offer;
pub use state::{
    existing_device_state, new_device_state, ExistingDevicePhase, ExistingDeviceState, LinkEffect,
    LinkEvent, LinkOffer, LinkPhase, LinkStage, LinkState, LinkStep, NewDevicePhase,
    NewDeviceState,
};
pub use words::LINK_WORDS;

#[cfg(test)]
mod tests;
