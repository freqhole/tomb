import { z } from "zod";
import type { KindEntry } from "../messages.js";

const ProbeSchema = z.object({
  type: z.literal("registry-probe"),
  v: z.number().int().nonnegative().max(1).default(1),
  text: z.string(),
}).passthrough();

export type Probe = z.infer<typeof ProbeSchema>;
export const handledProbes: Array<{ message: Probe; fromNodeId: string }> = [];
export const PROBE: KindEntry<Probe> = {
  ty: "registry-probe",
  request: true,
  max_v: 1,
  decode: (value) => ProbeSchema.parse(value),
  encode: (message) => ProbeSchema.parse(message),
  handle: (message, fromNodeId) => { handledProbes.push({ message, fromNodeId }); },
};
