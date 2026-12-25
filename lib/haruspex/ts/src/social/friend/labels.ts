// local labels a person puts on a friend (alias, tags) and the bounds a received contact card
// must meet before it is stored. pure functions; the shared fixture decides the cases.

import type { ContactProfile } from "../profile/contact-profile.js";
import { validateAvatar, validateBio, validateDisplayName } from "../profile/profile.js";
import { SOCIAL_LIMIT_BOUNDS } from "../core/limits.js";

export const ALIAS_MAX_CHARS = 64;
export const TAG_MAX_CHARS = 32;
// the record bound is the tagsPerFriend ceiling; the effective limit is checked by the peer.
const maxTags = SOCIAL_LIMIT_BOUNDS.tagsPerFriend.max;
/** the sync clocks a friend edge keeps: one per tag held plus the newest removals. */
export const MAX_TAG_CLOCKS = 2 * maxTags;

const chars = (value: string): number => Array.from(value).length;

export type Labelled<T> = { readonly ok: true; readonly value: T } | { readonly ok: false };

/** a trimmed alias, or null when the input is null or blank (which clears it). */
export function normalizeAlias(value: string | null): Labelled<string | null> {
  if (value === null) return { ok: true, value: null };
  const name = validateDisplayName(value);
  if (!name.ok || chars(name.value) > ALIAS_MAX_CHARS) return { ok: false };
  return { ok: true, value: name.value === "" ? null : name.value };
}

/** a trimmed tag: 1 to 32 characters, no control characters; case is kept. */
export function normalizeTag(value: string): Labelled<string> {
  const name = validateDisplayName(value);
  if (!name.ok || name.value === "" || chars(name.value) > TAG_MAX_CHARS) return { ok: false };
  return { ok: true, value: name.value };
}

/** a stored list: at most 16 tags, each already normalized, no exact duplicates. */
export function validTagList(tags: readonly string[]): boolean {
  if (tags.length > maxTags) return false;
  const seen = new Set<string>();
  for (const tag of tags) {
    const normalized = normalizeTag(tag);
    if (!normalized.ok || normalized.value !== tag || seen.has(tag)) return false;
    seen.add(tag);
  }
  return true;
}

/** what a sender claims about itself. */
export interface ContactCardInput {
  readonly name: string;
  readonly bio: string | null;
  readonly avatar?: string | null;
  readonly accent: number | null;
}

/** a card that meets the profile bounds, or null (an invalid card is ignored, never partly kept). */
export function normalizeContactCard(input: ContactCardInput | null | undefined): ContactProfile | null {
  if (input == null) return null;
  const name = validateDisplayName(input.name);
  if (!name.ok || name.value === "") return null;
  let bio: string | null = null;
  if (input.bio !== null && input.bio !== undefined) {
    const checked = validateBio(input.bio);
    if (!checked.ok) return null;
    bio = checked.value === "" ? null : checked.value;
  }
  const accent = input.accent ?? null;
  if (accent !== null && !Number.isSafeInteger(accent)) return null;
  const avatar = input.avatar ?? null;
  if (avatar !== null && (!avatar.startsWith("blake3:") || !validateAvatar(avatar).ok)) return null;
  return { name: name.value, bio, avatar, accent };
}
