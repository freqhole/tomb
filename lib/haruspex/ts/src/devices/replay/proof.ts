import type { VerifySignature } from "../../identity/signing.js";
import { verifySignature } from "../../identity/verify-signature.js";
import { CanonicalJsonError } from "../../record/canonical.js";
import type { DeviceOp, DeviceOpStatement, OpRejection } from "../ops.js";
import { deviceOpId, deviceOpStatementBytes, validDeviceOpStatement } from "../statement.js";

export async function inspect({ id, statement, signature, accepted }: DeviceOp, verify: VerifySignature): Promise<{
  statement?: DeviceOpStatement;
  reason?: OpRejection;
}> {
  if (!validDeviceOpStatement(statement)) return { reason: "malformed" };
  let bytes: Uint8Array;
  try {
    bytes = deviceOpStatementBytes(statement);
  } catch (error) {
    if (error instanceof CanonicalJsonError) return { reason: "malformed" };
    throw error;
  }
  if (deviceOpId(bytes) !== id || (statement.kind !== "add_key" && accepted !== undefined)) return { reason: "malformed" };
  if (!await verify(statement.by, bytes, signature)) return { statement, reason: "bad_signature" };
  if (statement.kind === "add_key" && (!accepted || !await verify(statement.key, bytes, accepted))) {
    return { statement, reason: "bad_acceptance" };
  }
  return { statement };
}

export async function hasDeviceOpProof(op: DeviceOp, verify: VerifySignature = verifySignature): Promise<boolean> {
  return (await inspect(op, verify)).reason === undefined;
}
