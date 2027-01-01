//! the signed operation set naming an identity and its devices. the port is
//! [`DeviceOpStore`], the operation builders and [`derive_device_set`]; stores
//! persist evidence, not derived authority. this module never depends on a
//! transport or the social engine. to remove it, detach its consumers and drop
//! its table in a new migration.

mod admission;
pub mod link;
mod memory;
mod ops;
mod recovery;
mod replay;
pub mod sqlite;
mod statement;
mod store;

pub use admission::{
    admit_device_ops, DeviceAdmission, DeviceLimits, DeviceQuota, DeviceQuotaRefusal,
};
pub use memory::MemoryDeviceOpStore;
pub use ops::{
    BackupKeyEntry, BackupKeyStatus, DeviceEntry, DeviceOp, DeviceOpError, DeviceOpKind,
    DeviceOpStatement, DeviceSet, DeviceStatus, DeviceSuspensionReason, IdentityRef, OpRejection,
    RejectedDeviceOp,
};
pub(crate) use recovery::{dependency_closure, recovery_status, refusal_reply, RecoveryStatus};
pub use replay::{derive_device_set, DEVICE_RULES};
pub use statement::{
    accept_add_key, create_add_backup_key, create_add_key, create_genesis, create_recover_key,
    create_remove_key, create_restore_key, device_op_id, device_op_statement_bytes, NewDevice,
};
pub use store::DeviceOpStore;

pub(crate) fn proves_op(identity: &IdentityRef, op: &DeviceOp) -> bool {
    &op.statement.identity == identity && replay::inspect(op).1.is_none()
}

#[cfg(test)]
mod authority_v1_tests;
#[cfg(test)]
mod backup_tests;
#[cfg(all(test, feature = "test-utils"))]
mod quota_tests;
#[cfg(test)]
mod tests;
