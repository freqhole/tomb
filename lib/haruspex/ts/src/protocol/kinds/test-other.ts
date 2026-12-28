import type { z } from "zod";
import type { KindEntry } from "../messages.js";
import { OtherSchema } from "./schema.js";

export type Other = z.infer<typeof OtherSchema>;
export const OTHER: KindEntry<Other> = {
  ty: "registry-other",
  request: false,
  max_v: 1,
  decode: (value) => OtherSchema.parse(value),
  encode: (message) => OtherSchema.parse(message),
};
