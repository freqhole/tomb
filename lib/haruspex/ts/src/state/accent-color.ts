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
