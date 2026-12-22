//! the signed operation set naming an identity and its devices. the port is
//! [`DeviceOpStore`], the operation builders and [`derive_device_set`]; stores
//! persist evidence, not derived authority. this module never depends on a
//! transport or the social engine. to remove it, detach its consumers and drop
//! its table in a new migration.

pub mod link;
mod memory;
mod ops;
mod replay;
pub mod sqlite;
mod statement;
mod store;

pub use memory::MemoryDeviceOpStore;
pub use ops::{
    DeviceEntry, DeviceOp, DeviceOpError, DeviceOpKind, DeviceOpStatement, DeviceSet, DeviceStatus,
    IdentityRef, OpRejection, RejectedDeviceOp,
};
pub use replay::derive_device_set;
pub use statement::{
    accept_add_key, create_add_key, create_genesis, create_remove_key, device_op_id,
    device_op_statement_bytes, NewDevice,
};
pub use store::DeviceOpStore;

#[cfg(test)]
mod tests;
