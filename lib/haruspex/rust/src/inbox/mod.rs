//! private inbox records, registry-based kinds, and inbox action dispatch.
//!
//! this module owns inbox data and app presentation registration. it imports
//! contracts and logic, never app crates. remove it by deleting this directory
//! and removing `pub mod inbox;` from the crate root.

mod access;
mod dismiss;
mod memory;
mod model;
pub mod read_model;
mod share;
mod social_store;
#[cfg(test)]
mod social_store_tests;
mod state;
#[cfg(any(test, feature = "test-utils"))]
pub mod testing;
pub mod wire;

pub use access::{list_inbox_authorized, InboxReadError};
pub use dismiss::{dispatch_inbox_authorized, InboxWriteError};
pub use memory::MemoryInboxStore;
pub use model::{
    dispatch_action, inbox_deterministic_id, receive_delivery, validate_app_display, ActionHandler,
    ActionResult, AppDisplay, AppDisplayError, AppEntry, AppPatch, AppRelay, AppVisibility,
    AppWrite, InboxAction, InboxActionFailure, InboxError, InboxItem, InboxItemBody,
    InboxItemDelivery, InboxOffer, InboxQuery, InboxRegistry, InboxState, InboxStore,
    InboxStoreError, InboxSummary, InsertResult, OpenLink, OwnKeyStore, RegistryError,
    ShareRecipient, APP_DESCRIPTION_MAX_CHARS, APP_ICON_MAX_BYTES, APP_ICON_MIME_TYPES,
    NO_EXPIRY_AT,
};
pub use share::{
    deliver_to_resource_admins, send_group_invite, send_share, DeliveryReport, DeliveryStatus,
    InboxDeliveryError, InboxDeliveryPort, PreparedOffer, SendShareInput, SendShareOutput,
    ShareApp, ShareError, SharePolicy, SharePolicyValidationError,
};
pub use social_store::SocialInboxStore;
