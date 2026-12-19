import { z } from "zod";

export const EnvelopeShape = {
  id: z.string().min(1),
  rev: z.number().nonnegative().refine(Number.isInteger),
  updated_at: z.number().refine(Number.isInteger),
  deleted_at: z.number().refine(Number.isInteger).nullable().default(null),
  v: z.number().positive().refine(Number.isInteger),
};

export const EnvelopeSchema = z.object(EnvelopeShape);
export type Envelope = z.output<typeof EnvelopeSchema>;

export const ENVELOPE_INDEX_UPDATED_AT = "by_updated_at";
export const ENVELOPE_INDEX_PEER = "by_peer";

export function bumpRev<T extends Envelope>(envelope: T, now: number): T {
  return { ...envelope, rev: envelope.rev + 1, updated_at: now };
}
