//! private inbox records, registry-based kinds, and inbox action dispatch.
//!
//! this module owns inbox data and app presentation registration. it imports
//! contracts and logic, never app crates. remove it by deleting this directory
//! and removing `pub mod inbox;` from the crate root.

mod memory;
mod model;
mod share;
pub mod wire;
#[cfg(any(test, feature = "test-utils"))]
pub mod testing;

pub use memory::MemoryInboxStore;
pub use model::{
    dispatch_action, inbox_deterministic_id, receive_delivery, AppEntry, ActionHandler, ActionResult, InboxAction,
    InboxActionFailure, InboxError, InboxItem, InboxItemBody, InboxItemDelivery, InboxOffer,
    InboxQuery, InboxRegistry, InboxState, InboxStore, InboxStoreError, InboxSummary,
    InsertResult, OpenLink, OwnKeyStore, RegistryError, ShareRecipient, NO_EXPIRY_AT,
};
pub use share::{
    deliver_to_resource_admins, DeliveryReport, DeliveryStatus,
    InboxDeliveryError, InboxDeliveryPort, SendShareOutput, ShareApp, ShareError,
    PreparedOffer, SharePolicy, SharePolicyValidationError, SendShareInput, send_group_invite,
    send_share,
};
