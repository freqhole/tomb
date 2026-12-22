import type { DeviceOp, IdentityRef } from "./ops.js";

export function checkDeviceOpBatch(identity: IdentityRef, ops: readonly DeviceOp[]): void {
  if (ops.some((op) => op.statement.identity !== identity)) {
    throw new Error("device operation does not belong to the store identity");
  }
}
