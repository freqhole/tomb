// which record versions this build reads and writes. a build must not rewrite a record whose `v`
// is above what it supports: it reads the record as unsupported, refuses to write it, and never
// deletes it. a newer build may have written it; this one must leave it exactly as it is.

/** the highest record `v` this build understands. */
export const SUPPORTED_RECORD_V = 1;

export function isSupportedRecordVersion(v: number): boolean {
  return v <= SUPPORTED_RECORD_V;
}
