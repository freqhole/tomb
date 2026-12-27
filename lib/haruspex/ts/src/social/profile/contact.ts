import { z } from "zod";

import { parsePeerKey, type PeerKey } from "../../identity/index.js";
import { ContactProfileSchema } from "./contact-profile.js";
import type { Introduction } from "../core/decision.js";

const peerKeySchema = z.custom<PeerKey>(
  (value) => {
    if (typeof value !== "string") return false;
    const parsed = parsePeerKey(value);
    return parsed.ok && parsed.peer_key === value;
  },
);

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
