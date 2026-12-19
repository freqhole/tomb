import { z } from "zod";

import { parsePeerKey, type PeerKey } from "../identity/index.js";
import type { Introduction } from "./decision.js";

const peerKeySchema = z.custom<PeerKey>(
  (value) => typeof value === "string" && parsePeerKey(value).ok,
);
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

/** a presentation snapshot only; private contact labels and relationship state stay separate. */
export const ContactSnapshotSchema = z.strictObject({
  peer: peerKeySchema,
  profile: ContactProfileSchema,
});
export type ContactSnapshot = z.output<typeof ContactSnapshotSchema>;

export function contactSnapshotFromIntroduction(
  peer: PeerKey,
  introduction: Introduction,
): ContactSnapshot {
  return ContactSnapshotSchema.parse({
    peer,
    profile: {
      name: introduction.name,
      bio: introduction.bio,
      avatar: introduction.avatar,
      accent: introduction.accent,
    },
  });
}
