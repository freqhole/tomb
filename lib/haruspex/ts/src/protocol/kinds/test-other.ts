import { z } from "zod";
import type { KindEntry } from "../messages.js";

const OtherSchema = z.object({
  type: z.literal("registry-other"),
  v: z.number().int().nonnegative().max(1),
  count: z.number().int().nonnegative(),
});

export type Other = z.infer<typeof OtherSchema>;
export const OTHER: KindEntry<Other> = {
  ty: "registry-other",
  request: false,
  max_v: 1,
  decode: (value) => OtherSchema.parse(value),
  encode: (message) => OtherSchema.parse(message),
};
