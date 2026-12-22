use crate::identity::verify_signature;

use super::super::ops::{DeviceOp, DeviceOpKind, DeviceOpStatement, OpRejection};
use super::super::statement::{device_op_id, device_op_statement_bytes};

pub(in crate::devices) fn inspect(
    op: &DeviceOp,
) -> (Option<&DeviceOpStatement>, Option<OpRejection>) {
    use OpRejection::*;

    let statement = &op.statement;
    if !statement.valid() || (statement.kind != DeviceOpKind::AddKey && op.accepted.is_some()) {
        return (None, Some(Malformed));
    }
    let Ok(bytes) = device_op_statement_bytes(statement) else {
        return (None, Some(Malformed));
    };
    if device_op_id(&bytes) != op.id {
        return (None, Some(Malformed));
    }
    let reason = if !verify_signature(&statement.by, &bytes, &op.signature) {
        Some(BadSignature)
    } else if statement.kind == DeviceOpKind::AddKey
        && !op
            .accepted
            .as_ref()
            .is_some_and(|accepted| verify_signature(&statement.key, &bytes, accepted))
    {
        Some(BadAcceptance)
    } else {
        None
    };
    (Some(statement), reason)
}

pub(super) fn rank(reason: Option<OpRejection>) -> u8 {
    match reason {
        None => 3,
        Some(OpRejection::BadAcceptance) => 2,
        Some(OpRejection::BadSignature) => 1,
        _ => 0,
    }
}
