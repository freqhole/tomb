// strict semantic versions for release versions on the wire and in policy. the format is
// `major.minor.patch` with an optional `-prerelease`; build metadata after `+` is checked and
// dropped. leading zeros, empty parts and anything over 64 bytes are refused. the order is the
// standard one: a prerelease sorts below its release, numeric identifiers compare as numbers and
// sort below alphanumeric ones.

/** the longest accepted version text in bytes, build metadata included. */
export const MAX_VERSION_BYTES = 64;

const MAX_PART = 4294967295;

export interface Semver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
}

export type VersionResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

function fail(error: string): { readonly ok: false; readonly error: string } {
  return { ok: false, error };
}

const IDENTIFIER = /^[0-9A-Za-z-]+$/;
const DIGITS = /^[0-9]+$/;

function isIdentifier(text: string): boolean {
  return IDENTIFIER.test(text);
}

function isNumeric(text: string): boolean {
  return DIGITS.test(text);
}

function part(text: string): number | undefined {
  if (!isNumeric(text) || (text.length > 1 && text.startsWith("0")) || text.length > 10) return undefined;
  const value = Number(text);
  return value <= MAX_PART ? value : undefined;
}

export function parseSemver(text: unknown): VersionResult<Semver> {
  if (typeof text !== "string" || text.length === 0) return fail("version is empty");
  if (new TextEncoder().encode(text).length > MAX_VERSION_BYTES) return fail("version is too long");
  const plus = text.indexOf("+");
  const rest = plus === -1 ? text : text.slice(0, plus);
  if (plus !== -1 && !text.slice(plus + 1).split(".").every(isIdentifier)) return fail("bad build metadata");
  const dash = rest.indexOf("-");
  const core = (dash === -1 ? rest : rest.slice(0, dash)).split(".");
  if (core.length !== 3) return fail("expected major.minor.patch");
  const numbers = core.map(part);
  if (numbers.some((value) => value === undefined)) return fail("a part is not a valid number");
  const prerelease = dash === -1 ? [] : rest.slice(dash + 1).split(".");
  for (const identifier of prerelease) {
    if (!isIdentifier(identifier)) return fail("bad prerelease identifier");
    if (isNumeric(identifier) && identifier.length > 1 && identifier.startsWith("0")) {
      return fail("a numeric prerelease identifier has a leading zero");
    }
  }
  const [major, minor, patch] = numbers as [number, number, number];
  return { ok: true, value: { major, minor, patch, prerelease } };
}

export function formatSemver(version: Semver): string {
  const core = `${version.major}.${version.minor}.${version.patch}`;
  return version.prerelease.length === 0 ? core : `${core}-${version.prerelease.join(".")}`;
}

function sign(value: number): -1 | 0 | 1 {
  return value < 0 ? -1 : value > 0 ? 1 : 0;
}

function compareIdentifiers(left: string, right: string): -1 | 0 | 1 {
  const leftNumeric = isNumeric(left);
  const rightNumeric = isNumeric(right);
  if (leftNumeric && rightNumeric) {
    return left.length !== right.length ? sign(left.length - right.length) : left < right ? -1 : left > right ? 1 : 0;
  }
  if (leftNumeric) return -1;
  if (rightNumeric) return 1;
  return left < right ? -1 : left > right ? 1 : 0;
}

function comparePrerelease(left: readonly string[], right: readonly string[]): -1 | 0 | 1 {
  if (left.length === 0 && right.length === 0) return 0;
  if (left.length === 0) return 1;
  if (right.length === 0) return -1;
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    const order = compareIdentifiers(left[index]!, right[index]!);
    if (order !== 0) return order;
  }
  return sign(left.length - right.length);
}

/** the standard order: -1 when `left` is below `right`, 0 when equal, 1 when above. */
export function compareSemver(left: Semver, right: Semver): -1 | 0 | 1 {
  return sign(left.major - right.major) ||
    sign(left.minor - right.minor) ||
    sign(left.patch - right.patch) ||
    comparePrerelease(left.prerelease, right.prerelease);
}

/** a plain `[from, to)` pair: `from` is inside, `to` is not. */
export interface VersionRange {
  readonly from: Semver;
  readonly to: Semver;
}

export function versionRange(from: Semver, to: Semver): VersionResult<VersionRange> {
  if (compareSemver(from, to) >= 0) return fail("a range must start below where it ends");
  return { ok: true, value: { from, to } };
}

export function rangeContains(range: VersionRange, version: Semver): boolean {
  return compareSemver(range.from, version) <= 0 && compareSemver(version, range.to) < 0;
}
