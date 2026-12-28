export const PROFILE_DISPLAY_NAME_MAX_CHARS = 64;
export const PROFILE_BIO_MAX_CHARS = 500;
export const PROFILE_BIO_MAX_LINES = 8;
export const PROFILE_AVATAR_MAX_BYTES = 1_474_560;
export const PROFILE_STATUS_MAX_CHARS = 80;
/** the most code points one status emoji grapheme may carry (a long zwj family sequence fits). */
export const PROFILE_STATUS_EMOJI_MAX_CODE_POINTS = 16;

/** a short line shown next to a name; `clearAt` is when the owner's clock removes it. */
export type ProfileStatus = {
  readonly text: string;
  readonly emoji?: string;
  readonly clearAt?: number;
  readonly via?: string;
};

export type ProfileRulesError =
  | "display_name_too_long"
  | "display_name_forbidden_character"
  | "bio_too_long"
  | "bio_too_many_lines"
  | "bio_forbidden_character"
  | "avatar_too_large"
  | "avatar_invalid"
  | "handle_invalid"
  | "status_too_long"
  | "status_forbidden_character"
  | "status_emoji_invalid"
  | "status_clear_at_invalid"
  | "status_invalid";

export type ProfileRulesResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ProfileRulesError };

export function forbiddenTextCharacter(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0;
  return code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    (code >= 0xd800 && code <= 0xdfff) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069);
}

export function trimProfileText(value: string): string {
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

export function validateAvatar(value: unknown): ProfileRulesResult<void> {
  if (typeof value !== "string") return { ok: false, error: "avatar_invalid" };
  if ([...value].some((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code >= 0xd800 && code <= 0xdfff;
  })) return { ok: false, error: "avatar_invalid" };
  if (new TextEncoder().encode(value).length > PROFILE_AVATAR_MAX_BYTES)
    return { ok: false, error: "avatar_too_large" };
  const blake3 = /^blake3:[0-9a-fA-F]{64}$/u.exec(value);
  if (blake3) return { ok: true, value: undefined };
  if (value.startsWith("data:")) {
    const comma = value.indexOf(",");
    if (comma < 0) return { ok: false, error: "avatar_invalid" };
    const metadata = value.slice(5, comma);
    const payload = value.slice(comma + 1);
    if (metadata.includes(";") && metadata.split(";").at(-1)?.toLowerCase() === "base64" &&
        !/[\p{White_Space}\p{Cc}]/u.test(metadata) && validBase64(payload)) {
      return { ok: true, value: undefined };
    }
  }
  return { ok: false, error: "avatar_invalid" };
}

function validBase64(value: string): boolean {
  if (!value || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(value)) return false;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  if (padding === 0) return true;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const last = alphabet.indexOf(value[value.length - padding - 1]);
  return padding === 1 ? (last & 3) === 0 : (last & 15) === 0;
}
