import { isSupportedRecordVersion, SUPPORTED_RECORD_V } from "../../record/support.js";
import { RecordIdSchema, type RecordId } from "./primitives.js";

export type SocialStoreErrorCode =
  | "conflict"
  | "claim_conflict"
  | "claim_mismatch"
  | "unavailable"
  | "unsupported_version"
  | "corrupt_record";

export class SocialStoreError extends Error {
  constructor(
    readonly code: SocialStoreErrorCode,
    readonly detail: string,
    readonly recordId?: RecordId,
    readonly target?: string,
  ) {
    super(detail);
    this.name = "SocialStoreError";
  }
}

export function assertSupportedRecord(record: { readonly id: string; readonly v: number }): void {
  if (isSupportedRecordVersion(record.v)) return;
  throw new SocialStoreError(
    "unsupported_version",
    `record ${record.id} has version ${record.v}; this build supports up to ${SUPPORTED_RECORD_V}`,
    RecordIdSchema.parse(record.id),
  );
}
