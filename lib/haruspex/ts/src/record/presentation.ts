import { z } from "zod";
import { PresentationV1Schema } from "./codegen/schema.js";
import type { Ext } from "./types.js";

export type PresentationV1 = z.output<typeof PresentationV1Schema>;

export const PRESENTATION_SPEC = Object.freeze({
  namespace: "presentation",
  owner: "haruspex",
  version: 1,
  carriageKinds: [
    "social.pending_request",
    "social.outbound_request",
    "social.relayed_request",
    "social.relayed_outcome",
    "social.profile_card",
  ] as const,
  maxBytes: 4096,
  validateV1(value: unknown): boolean {
    const parsed = PresentationV1Schema.safeParse(value);
    return parsed.success && parsed.data.v === 1 &&
      (parsed.data.accent == null || Number.isSafeInteger(parsed.data.accent));
  },
});

export function presentationFromExt(ext: Ext): PresentationV1 | undefined {
  const parsed = PresentationV1Schema.safeParse(ext[PRESENTATION_SPEC.namespace]);
  return parsed.success && parsed.data.v === 1 ? parsed.data : undefined;
}
