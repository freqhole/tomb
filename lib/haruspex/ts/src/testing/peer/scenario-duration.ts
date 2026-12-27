import { z } from "zod";

import { MAX_UNIX_MILLIS } from "../../social/core/primitives.js";

const durationUnits = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

function durationMillis(text: string): number | undefined {
  const match = /^([1-9][0-9]*)([smhd])$/.exec(text);
  if (!match || match[0] !== text) return undefined;
  const millis = Number(match[1]) * durationUnits[match[2] as keyof typeof durationUnits];
  return Number.isSafeInteger(millis) && millis <= MAX_UNIX_MILLIS ? millis : undefined;
}

export function parseDuration(text: string): number {
  const millis = durationMillis(text);
  if (millis === undefined) throw new Error(`invalid scenario duration: ${text}`);
  return millis;
}

export const scenarioDurationSchema = z.string().refine((value) => durationMillis(value) !== undefined, {
  message: "expected a positive integer duration with s, m, h or d suffix within the safe millisecond range",
});
