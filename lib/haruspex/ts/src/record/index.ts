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
  DEFAULT_RECORD_LIMITS,
  createExtraCounter,
  ext,
  withExtra,
} from "./extra.js";
export type { ExtraCounter, ExtraDropReport, RecordLimits, WithExtraOptions } from "./extra.js";
export type { Enveloped, Ext, Extra, RecordBodySpec } from "./types.js";
export { createExtRegistry, ExtRegistry } from "./ext_registry.js";
export type { ExtSpec } from "./ext_registry.js";
export { PRESENTATION_SPEC, presentationFromExt } from "./presentation.js";
export type { PresentationV1 } from "./presentation.js";
export { createEnvelopeIdbStore } from "./idb.js";
export type { EnvelopeIdbOptions, EnvelopeStore } from "./idb.js";
export { SUPPORTED_RECORD_V, isSupportedRecordVersion } from "./support.js";
