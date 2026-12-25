import { z } from "zod";

import {
  PROFILE_AVATAR_MAX_BYTES,
  PROFILE_BIO_MAX_CHARS,
  PROFILE_BIO_MAX_LINES,
  PROFILE_DISPLAY_NAME_MAX_CHARS,
  PROFILE_STATUS_EMOJI_MAX_CODE_POINTS,
  PROFILE_STATUS_MAX_CHARS,
  validateAvatar,
  type ProfileRulesResult,
  type ProfileStatus,
} from "./values.js";
export {
  PROFILE_AVATAR_MAX_BYTES,
  PROFILE_BIO_MAX_CHARS,
  PROFILE_BIO_MAX_LINES,
  PROFILE_DISPLAY_NAME_MAX_CHARS,
  PROFILE_STATUS_EMOJI_MAX_CODE_POINTS,
  PROFILE_STATUS_MAX_CHARS,
  validateAvatar,
} from "./values.js";
export type { ProfileRulesError, ProfileRulesResult, ProfileStatus } from "./values.js";

export const PROFILE_HANDLE_MIN_CHARS = 2;
export const PROFILE_HANDLE_MAX_CHARS = 32;
export const PROFILE_PRESENTATION_NAMESPACE = "presentation";

export interface ProfileRuleLimits {
  readonly displayNameMaxChars: number;
  readonly bioMaxChars: number;
  readonly bioMaxLines: number;
  readonly avatarMaxBytes: number;
}

export function defaultProfileRuleLimits(): ProfileRuleLimits {
  return {
    displayNameMaxChars: PROFILE_DISPLAY_NAME_MAX_CHARS,
    bioMaxChars: PROFILE_BIO_MAX_CHARS,
    bioMaxLines: PROFILE_BIO_MAX_LINES,
    avatarMaxBytes: PROFILE_AVATAR_MAX_BYTES,
  };
}

export class ProfileRules {
  constructor(
    readonly displayNameMaxChars = PROFILE_DISPLAY_NAME_MAX_CHARS,
    readonly bioMaxChars = PROFILE_BIO_MAX_CHARS,
    readonly bioMaxLines = PROFILE_BIO_MAX_LINES,
    readonly avatarMaxBytes = PROFILE_AVATAR_MAX_BYTES,
  ) {
    const limits = [
      [displayNameMaxChars, PROFILE_DISPLAY_NAME_MAX_CHARS],
      [bioMaxChars, PROFILE_BIO_MAX_CHARS],
      [bioMaxLines, PROFILE_BIO_MAX_LINES],
      [avatarMaxBytes, PROFILE_AVATAR_MAX_BYTES],
    ];
    if (limits.some(([value, max]) => !Number.isSafeInteger(value) || value < 0 || value > max)) {
      throw new RangeError("profile limit exceeds the shared maximum");
    }
  }

  static fromLimits(limits: ProfileRuleLimits): ProfileRules {
    if (![limits.displayNameMaxChars, limits.bioMaxChars, limits.bioMaxLines, limits.avatarMaxBytes]
      .every(Number.isSafeInteger)) {
      throw new RangeError("profile limits must be safe integers");
    }
    return new ProfileRules(
      limits.displayNameMaxChars,
      limits.bioMaxChars,
      limits.bioMaxLines,
      limits.avatarMaxBytes,
    );
  }

  intersect(other: ProfileRules): ProfileRules {
    return new ProfileRules(
      Math.min(this.displayNameMaxChars, other.displayNameMaxChars),
      Math.min(this.bioMaxChars, other.bioMaxChars),
      Math.min(this.bioMaxLines, other.bioMaxLines),
      Math.min(this.avatarMaxBytes, other.avatarMaxBytes),
    );
  }

  validateDisplayName(value: unknown): ProfileRulesResult<string> {
    const result = validateDisplayName(value);
    if (result.ok && Array.from(result.value).length > this.displayNameMaxChars) {
      return { ok: false, error: "display_name_too_long" };
    }
    return result;
  }

  validateBio(value: unknown): ProfileRulesResult<string> {
    const result = validateBio(value);
    if (result.ok && Array.from(result.value).length > this.bioMaxChars) {
      return { ok: false, error: "bio_too_long" };
    }
    if (result.ok && result.value.split("\n").length > this.bioMaxLines) {
      return { ok: false, error: "bio_too_many_lines" };
    }
    return result;
  }

  validateAvatar(value: unknown): ProfileRulesResult<void> {
    const result = validateAvatar(value);
    if (result.ok && typeof value === "string" &&
        new TextEncoder().encode(value).length > this.avatarMaxBytes) {
      return { ok: false, error: "avatar_too_large" };
    }
    return result;
  }

  validateHandle(value: unknown): ProfileRulesResult<string> {
    return validateHandle(value);
  }

  /** checks a status; with `now`, a `clearAt` must also lie in the future. */
  validateStatus(value: unknown, now?: number): ProfileRulesResult<ProfileStatus> {
    return validateStatus(value, now);
  }
}

function forbiddenTextCharacter(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0;
  return code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    (code >= 0xd800 && code <= 0xdfff) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069);
}

function trimProfileText(value: string): string {
  const chars = Array.from(value);
  const whitespace = (ch: string) => {
    const code = ch.codePointAt(0) ?? 0;
    return (code >= 9 && code <= 13) || code === 0x20 || code === 0x85 ||
      code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a) ||
      code === 0x2028 || code === 0x2029 || code === 0x202f ||
      code === 0x205f || code === 0x3000;
  };
  let start = 0;
  let end = chars.length;
  while (start < end && whitespace(chars[start])) start++;
  while (end > start && whitespace(chars[end - 1])) end--;
  return chars.slice(start, end).join("");
}

export function validateDisplayName(value: unknown): ProfileRulesResult<string> {
  if (typeof value !== "string") return { ok: false, error: "display_name_forbidden_character" };
  if ([...value].some(forbiddenTextCharacter))
    return { ok: false, error: "display_name_forbidden_character" };
  const normalized = trimProfileText(value);
  if (Array.from(normalized).length > PROFILE_DISPLAY_NAME_MAX_CHARS)
    return { ok: false, error: "display_name_too_long" };
  return { ok: true, value: normalized };
}

export function validateBio(value: unknown): ProfileRulesResult<string> {
  if (typeof value !== "string") return { ok: false, error: "bio_forbidden_character" };
  if ([...value].some((ch) => ch !== "\n" && forbiddenTextCharacter(ch)))
    return { ok: false, error: "bio_forbidden_character" };
  const normalized = trimProfileText(value);
  if (Array.from(normalized).length > PROFILE_BIO_MAX_CHARS)
    return { ok: false, error: "bio_too_long" };
  if (normalized.split("\n").length > PROFILE_BIO_MAX_LINES)
    return { ok: false, error: "bio_too_many_lines" };
  return { ok: true, value: normalized };
}

/**
 * a status is `{ text, emoji?, clearAt? }` and nothing else. text follows the display name
 * character rules, is trimmed and holds at most 80 code points; text may be empty only when an
 * emoji is set. the emoji is one grapheme by a dependency-free rule shared with rust:
 * `base (extender | zwj base)*`, where a regional indicator base takes exactly one more regional
 * indicator, with at most 16 code points. `clearAt` is a positive integer of unix milliseconds.
 */
export function validateStatus(value: unknown, now?: number): ProfileRulesResult<ProfileStatus> {
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some((key) => !["text", "emoji", "clearAt"].includes(key))) {
    return { ok: false, error: "status_invalid" };
  }
  const { text, emoji, clearAt } = value as Record<string, unknown>;
  if (typeof text !== "string") return { ok: false, error: "status_invalid" };
  if ([...text].some(forbiddenTextCharacter)) return { ok: false, error: "status_forbidden_character" };
  const normalized = trimProfileText(text);
  if (Array.from(normalized).length > PROFILE_STATUS_MAX_CHARS) return { ok: false, error: "status_too_long" };
  if (emoji !== undefined && (typeof emoji !== "string" || !isOneEmojiGrapheme(emoji))) {
    return { ok: false, error: "status_emoji_invalid" };
  }
  if (normalized === "" && emoji === undefined) return { ok: false, error: "status_invalid" };
  if (clearAt !== undefined && (typeof clearAt !== "number" || !Number.isSafeInteger(clearAt) || clearAt <= 0 ||
      (now !== undefined && clearAt <= now))) {
    return { ok: false, error: "status_clear_at_invalid" };
  }
  return {
    ok: true,
    value: {
      text: normalized,
      ...(emoji === undefined ? {} : { emoji: emoji as string }),
      ...(clearAt === undefined ? {} : { clearAt: clearAt as number }),
    },
  };
}

const ZWJ = 0x200d;
const isRegionalIndicator = (code: number) => code >= 0x1f1e6 && code <= 0x1f1ff;
const isEmojiExtender = (code: number) =>
  (code >= 0xfe00 && code <= 0xfe0f) || (code >= 0x1f3fb && code <= 0x1f3ff) || code === 0x20e3 ||
  (code >= 0xe0020 && code <= 0xe007f) || (code >= 0x300 && code <= 0x36f);
const isEmojiBase = (ch: string) => {
  const code = ch.codePointAt(0) ?? 0;
  return code !== ZWJ && !isEmojiExtender(code) && !forbiddenTextCharacter(ch) && trimProfileText(ch) !== "";
};

function isOneEmojiGrapheme(value: string): boolean {
  const chars = Array.from(value);
  if (chars.length === 0 || chars.length > PROFILE_STATUS_EMOJI_MAX_CODE_POINTS) return false;
  let index = 0;
  const base = () => {
    const ch = chars[index];
    if (ch === undefined || !isEmojiBase(ch)) return false;
    index++;
    if (isRegionalIndicator(ch.codePointAt(0) ?? 0)) {
      const next = chars[index];
      if (next === undefined || !isRegionalIndicator(next.codePointAt(0) ?? 0)) return false;
      index++;
    }
    return true;
  };
  if (!base()) return false;
  while (index < chars.length) {
    const code = chars[index].codePointAt(0) ?? 0;
    if (isEmojiExtender(code)) {
      index++;
    } else if (code === ZWJ) {
      index++;
      if (!base()) return false;
    } else {
      return false;
    }
  }
  return true;
}

export function validateHandle(value: unknown): ProfileRulesResult<string> {
  if (typeof value !== "string" ||
      value.length < PROFILE_HANDLE_MIN_CHARS ||
      value.length > PROFILE_HANDLE_MAX_CHARS ||
      !/^[a-z0-9._-]+$/u.test(value))
    return { ok: false, error: "handle_invalid" };
  return { ok: true, value };
}

export const ProfileFieldSchema = z.custom<ProfileField>((value) =>
  typeof value === "string" &&
  (["name", "avatar", "bio", "accent", "apps"].includes(value) ||
    (value.startsWith("ext:") && value.length > "ext:".length))
);
export type ProfileField =
  | "name" | "avatar" | "bio" | "accent" | "apps" | `ext:${string}`;

export type ProfileAudience =
  | "requester" | `group:${string}` | "friend" | "relay" | "stranger" | "everyone";
export const ProfileAudienceSchema = z.custom<ProfileAudience>((value) =>
  typeof value === "string" && (
    ["requester", "friend", "relay", "stranger", "everyone"].includes(value) ||
    (value.startsWith("group:") && value.length > "group:".length)
  )
);

export const ProfileDisclosureRuleSchema = z.strictObject({
  audience: ProfileAudienceSchema,
  fields: z.array(ProfileFieldSchema),
});
export interface ProfileDisclosureRule {
  readonly audience: ProfileAudience;
  readonly fields: readonly ProfileField[];
}

export const ProfilePolicySchema = z.strictObject({
  disclosure: z.array(ProfileDisclosureRuleSchema),
});
export interface ProfilePolicy {
  readonly disclosure: readonly ProfileDisclosureRule[];
}

/** complete trusted context; neither audiences nor exact group ids are inferred. */
export const ProfileAudienceFactsSchema = z.strictObject({
  audiences: z.array(z.enum(["requester", "friend", "relay", "stranger"])),
  groups: z.array(z.string().min(1)),
});
export interface ProfileAudienceFacts {
  readonly audiences: readonly ("requester" | "friend" | "relay" | "stranger")[];
  readonly groups: readonly string[];
}

export interface ProfileDisclosure {
  readonly fields: readonly ProfileField[];
  readonly matchedRuleIndex: number | null;
}

export type ProfileDisclosureError =
  | "missing_policy" | "missing_facts" | "missing_bounds"
  | "invalid_policy" | "invalid_facts" | "invalid_bounds";
export type ProfileDisclosureResult =
  | { readonly ok: true; readonly value: ProfileDisclosure }
  | { readonly ok: false; readonly error: ProfileDisclosureError };

/** explicit v1 defaults; selecting `apps` never publishes an app without opt-in. */
export function defaultProfilePolicy(): ProfilePolicy {
  const all: ProfileField[] = ["name", "avatar", "bio", "accent", "apps", "ext:presentation"];
  return {
    disclosure: [
      { audience: "requester", fields: [...all] },
      { audience: "group:*", fields: [...all] },
      { audience: "friend", fields: [...all] },
      { audience: "relay", fields: [...all] },
      { audience: "stranger", fields: [] },
    ],
  };
}

/**
 * selects the first matching rule then intersects app bounds. missing or invalid
 * authorization data fails closed; this returns fields, not profile values.
 */
export function evaluateProfileDisclosure(
  policy: unknown,
  facts: unknown,
  allowedProfileFields: unknown,
): ProfileDisclosureResult {
  if (policy == null) return { ok: false, error: "missing_policy" };
  if (facts == null) return { ok: false, error: "missing_facts" };
  if (allowedProfileFields == null) return { ok: false, error: "missing_bounds" };
  const parsedPolicy = ProfilePolicySchema.safeParse(policy);
  if (!parsedPolicy.success) return { ok: false, error: "invalid_policy" };
  const parsedFacts = ProfileAudienceFactsSchema.safeParse(facts);
  if (!parsedFacts.success) return { ok: false, error: "invalid_facts" };
  const parsedBounds = z.array(ProfileFieldSchema).safeParse(allowedProfileFields);
  if (!parsedBounds.success) return { ok: false, error: "invalid_bounds" };

  const context = parsedFacts.data;
  for (const [index, rule] of parsedPolicy.data.disclosure.entries()) {
    const audience = rule.audience;
    const matches = audience === "everyone" ||
      (audience === "group:*"
        ? context.groups.length > 0
        : audience.startsWith("group:")
          ? context.groups.includes(audience.slice("group:".length))
          : context.audiences.some((fact) => fact === audience));
    if (matches) {
      return {
        ok: true,
        value: {
          fields: [...new Set(rule.fields.filter((field) =>
            parsedBounds.data.some((allowed) => equivalentProfileField(field, allowed))
          ))],
          matchedRuleIndex: index,
        },
      };
    }

  }
  return { ok: true, value: { fields: [], matchedRuleIndex: null } };
}

export function equivalentProfileField(left: ProfileField, right: ProfileField): boolean {
  return left === right ||
    (left === "accent" && right === "ext:presentation") ||
    (right === "accent" && left === "ext:presentation");
}
