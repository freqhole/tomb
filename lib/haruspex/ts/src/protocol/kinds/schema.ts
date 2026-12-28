import { z } from "zod";

export const ProbeSchema = z.object({
  type: z.literal("registry-probe"),
  v: z.number().int().nonnegative().max(1).default(1),
  text: z.string(),
}).passthrough();

export const OtherSchema = z.object({
  type: z.literal("registry-other"),
  v: z.number().int().nonnegative().max(1),
  count: z.number().int().nonnegative(),
});
