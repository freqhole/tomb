import { EnvelopeSchema as GeneratedEnvelopeSchema } from "./codegen/schema.js";
import { z } from "zod";

export const EnvelopeShape = GeneratedEnvelopeSchema.shape;
export const EnvelopeSchema = GeneratedEnvelopeSchema.transform(envelope => ({
  ...envelope,
  deleted_at: envelope.deleted_at ?? null,
  hlc: envelope.hlc ?? "",
  origin: envelope.origin ?? null,
}));
export type Envelope = z.output<typeof GeneratedEnvelopeSchema> & { deleted_at: number | null };

export const ENVELOPE_INDEX_UPDATED_AT = "by_updated_at";
export const ENVELOPE_INDEX_PEER = "by_peer";

export function bumpRev<T extends Envelope>(envelope: T, now: number): T {
  return { ...envelope, rev: envelope.rev + 1, updated_at: now };
}
