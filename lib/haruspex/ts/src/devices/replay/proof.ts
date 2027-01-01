import type { VerifySignature } from "../../identity/signing.js";
import { verifySignature } from "../../identity/verify-signature.js";
import { CanonicalJsonError } from "../../record/canonical.js";
import type { DeviceOp, DeviceOpStatement, OpRejection } from "../ops.js";
import { ACCEPTING_KINDS, deviceOpId, deviceOpStatementBytes, knownDeviceOpKind, validDeviceOpStatement } from "../statement.js";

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
  // `accepted` is required on the key-introducing kinds, refused on the other known ones, and left
  // unchecked on unknown kinds so newer ones stay deliverable.
  const accepting = ACCEPTING_KINDS.includes(statement.kind);
  if (deviceOpId(bytes) !== id || (!accepting && accepted !== undefined && knownDeviceOpKind(statement.kind))) {
    return { reason: "malformed" };
  }
  if (!await verify(statement.by, bytes, signature)) return { statement, reason: "bad_signature" };
  if (accepting && (!accepted || !await verify(statement.key, bytes, accepted))) {
    return { statement, reason: "bad_acceptance" };
  }
  return { statement };
}

export async function hasDeviceOpProof(op: DeviceOp, verify: VerifySignature = verifySignature): Promise<boolean> {
  return (await inspect(op, verify)).reason === undefined;
}
