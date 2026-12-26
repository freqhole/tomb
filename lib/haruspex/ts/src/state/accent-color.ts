/** convert the canonical rgb integer to the hex form used by storage. */
export function accentToHex(color: number): string {
  return `#${(color & 0xffffff).toString(16).padStart(6, "0")}`;
}

/**
 * parse a stored rgb hex value. zero is the shared sentinel for "no accent",
 * so it is indistinguishable from black.
 */
export function accentFromHex(hex: string): number | undefined {
  const digits = hex.replace(/^#+/, "");
  if (!/^[+-]?[0-9a-fA-F]+$/.test(digits)) return undefined;

  const negative = digits.startsWith("-");
  const unsignedDigits = digits.replace(/^[+-]/, "");
  const magnitude = BigInt(`0x${unsignedDigits}`);
  const value = negative ? -magnitude : magnitude;
  const minI64 = -(1n << 63n);
  const maxI64 = (1n << 63n) - 1n;
  if (value < minI64 || value > maxI64) return undefined;

  const number = Number(value);
  return BigInt(number) === value ? number : undefined;
}

/** the palette an avatar falls back to when its person has no chosen accent. */
export const ACCENT_TONES = ["pink", "violet", "blue", "green", "orange", "yellow", "teal", "rose"] as const;
export type AccentTone = (typeof ACCENT_TONES)[number];

export function isAccentTone(value: unknown): value is AccentTone {
  return typeof value === "string" && (ACCENT_TONES as readonly string[]).includes(value);
}

/** a default accent for someone without a chosen one: the same id always gets the same tone (fnv-1a). */
export function accentToneFor(id: string): AccentTone {
  let hash = 0x811c9dc5;
  for (const char of id) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
  return ACCENT_TONES[(hash >>> 0) % ACCENT_TONES.length];
}
