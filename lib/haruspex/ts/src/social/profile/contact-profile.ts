import { z } from "zod";
import { measureJson } from "../../record/extra.js";
import { validateAvatar, validateBio, validateDisplayName } from "./values.js";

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

const avatarReference = (avatar: string) => avatar.startsWith("blake3:") && validateAvatar(avatar).ok;

export function normalizedContactProfile(input: z.input<typeof ContactProfileSchema>): ContactProfile | null {
  const name = validateDisplayName(input.name);
  if (!name.ok) return null;
  const bio = input.bio == null ? null : validateBio(input.bio);
  if (bio && !bio.ok) return null;
  const accent = input.accent ?? null;
  if (accent !== null && !Number.isSafeInteger(accent)) return null;
  const avatar = input.avatar ?? null;
  if (avatar !== null && !avatarReference(avatar)) return null;
  return { name: name.value, bio: bio?.value || null, avatar, accent };
}

export const REQUEST_PROFILE_KEY = "haruspex.request-profile";
const MAX_REQUEST_PROFILE_BYTES = 8_400;

export function readRequestProfile(value: unknown): ContactProfile | undefined {
  if (value == null) return;
  try {
    if (measureJson(value).bytes > MAX_REQUEST_PROFILE_BYTES) return;
  } catch {
    return;
  }
  const parsed = ContactProfileSchema.safeParse(value);
  if (!parsed.success) return;
  const { avatar } = parsed.data;
  const card = normalizedContactProfile({
    ...parsed.data, avatar: avatar && avatarReference(avatar) ? avatar.toLowerCase() : null,
  });
  if (card && (card.name || card.bio !== null || card.avatar !== null || card.accent !== null) &&
      measureJson(card).bytes <= MAX_REQUEST_PROFILE_BYTES) return card;
}

/** a malformed optional card never discards the surrounding admitted request or receipt. */
export const requestProfileField = z.unknown().transform(readRequestProfile).optional();
