//! devices linked to accounts, with the rules for who may hold one.
//!
//! the raw device rows are `identity::DeviceNode` and the identity store's
//! device methods. `ManagedDeviceStore` adds the checked operations an
//! application would otherwise re-implement: linking needs an active account,
//! admin assignment refuses the root account, and "allow this node" is one
//! transaction that can create the account it links.

pub mod sqlite;
pub mod store;

pub use store::{
    AllowDevice, AllowTarget, AllowedDevice, DeviceManagementError, DeviceWithAccount,
    ManagedDeviceStore,
};
