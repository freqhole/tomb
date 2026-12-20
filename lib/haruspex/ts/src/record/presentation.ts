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
    return parsePresentation(value) !== undefined;
  },
});

function parsePresentation(value: unknown): PresentationV1 | undefined {
  const parsed = PresentationV1Schema.safeParse(value);
  return parsed.success && parsed.data.v === 1 &&
    (parsed.data.accent == null || Number.isSafeInteger(parsed.data.accent))
    ? parsed.data : undefined;
}

export function presentationFromExt(ext: Ext): PresentationV1 | undefined {
  if (!Object.hasOwn(ext, PRESENTATION_SPEC.namespace)) return undefined;
  return parsePresentation(ext[PRESENTATION_SPEC.namespace]);
}
