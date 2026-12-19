/** shared record envelopes, bounded extensions, and canonical JSON. */
export { CanonicalJsonError, canonicalJson } from "./canonical.js";
export {
  ENVELOPE_INDEX_PEER,
  ENVELOPE_INDEX_UPDATED_AT,
  EnvelopeSchema,
  EnvelopeShape,
  bumpRev,
} from "./envelope.js";
export type { Envelope } from "./envelope.js";
export {
  EXTRA_MAX_BYTES,
  EXTRA_MAX_DEPTH,
  createExtraCounter,
  ext,
  withExtra,
} from "./extra.js";
export type { ExtraCounter, ExtraDropReport, WithExtraOptions } from "./extra.js";
export { createEnvelopeIdbStore } from "./idb.js";
export type { EnvelopeIdbOptions, EnvelopeStore } from "./idb.js";
