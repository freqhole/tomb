import { z } from "zod";

const optionalText = z.string().nullish().transform((value) => value ?? null);
const optionalAccent = z.number().int().safe().nullish().transform((value) => value ?? null);

/** profile values suitable for a portable contact view; this is not identity proof. */
export const ContactProfileSchema = z.strictObject({
  name: z.string(),
  bio: optionalText,
  avatar: optionalText,
  accent: optionalAccent,
});
export type ContactProfile = z.output<typeof ContactProfileSchema>;
