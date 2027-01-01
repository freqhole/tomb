// the file's key slot shape (binary fields as base64url), the typed failure, the backup rng, and
// the aes-256-gcm-v1 seal and open plus the length-prefixed tuple they use.

import { blake3 } from "@noble/hashes/blake3.js";

import { fromBase64url } from "../identity/foundation/base64url.js";
import { hexEncode } from "../identity/foundation/hex.js";
import type { SuiteRef } from "../identity/foundation/index.js";
import { canonicalJson } from "../record/canonical.js";

export const AES_GCM = "aes-256-gcm-v1";
export const HKDF_SHA256 = "hkdf-sha256-v1";

export const suite = (id: string): SuiteRef => ({ id, version: 1 });
export const isSuite = (ref: SuiteRef, id: string) => ref.id === id && ref.version === 1;

/** the file's one slot shape: the dataset key wrapped under the recovery code's wrap key. */
export interface KeySlot {
  kind: "recovery_code"; slot_id: string; generation: number; kdf_suite: SuiteRef; wrap_suite: SuiteRef;
  salt: string; nonce: string; wrapped_key: string;
}

/** why a file failed to open. */
export type BundleInvalid =
  | "malformed" | "unsupported_version" | "unknown_suite" | "wrong_key" | "tampered" | "dataset_invalid";

export type BackupFailure =
  | { code: "recovery_code_invalid" }
  /** a recovery string of a version this build does not read: "this recovery code needs a newer version". */
  | { code: "recovery_code_unsupported" }
  | { code: "bundle_invalid"; reason: BundleInvalid }
  /** the file or its plaintext is over its scope's cap. */
  | { code: "bundle_too_large"; bytes: number; cap: number };

export class BackupError extends Error {
  constructor(readonly failure: BackupFailure) {
    super(failure.code === "bundle_invalid" ? `bundle invalid: ${failure.reason}` : failure.code);
    this.name = "BackupError";
  }
}

export const invalid = (reason: BundleInvalid) => new BackupError({ code: "bundle_invalid", reason });

/** where randomness comes from; `seededBackupRng` reproduces the shared fixtures. */
export interface BackupRng {
  draw(length: number): Uint8Array<ArrayBuffer>;
}

export const osBackupRng: BackupRng = { draw: length => crypto.getRandomValues(new Uint8Array(length)) };

/** draw `i` is `blake3(key = seed, u64_be(i))` cut to `length` (at most 32), as rust's `BackupRng::Seeded`. */
export function seededBackupRng(seed: Uint8Array): BackupRng {
  let counter = 0n;
  return {
    draw(length) {
      const message = new Uint8Array(8);
      new DataView(message.buffer).setBigUint64(0, counter++);
      return Uint8Array.from(blake3(message, { key: seed }).subarray(0, length));
    },
  };
}

/** a v4 uuid, lowercase hyphenated, from a 16-byte draw. */
export function uuidFrom(draw: Uint8Array): string {
  const b = Uint8Array.from(draw);
  b[6] = 0x40 | (b[6] & 0x0f);
  b[8] = 0x80 | (b[8] & 0x3f);
  return uuidText(hexEncode(b));
}

const uuidText = (hex: string) =>
  `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;

/**
 * assumption: as rust's `tuple`: each element as utf-8 preceded by its byte length as a
 * big-endian u32 (integers in decimal, uuids lowercase hyphenated, a suite as canonical json).
 */
export function tuple(parts: readonly string[]): Uint8Array<ArrayBuffer> {
  const encoded = parts.map(part => new TextEncoder().encode(part));
  const out = new Uint8Array(encoded.reduce((total, part) => total + 4 + part.length, 0));
  const view = new DataView(out.buffer);
  let at = 0;
  for (const part of encoded) {
    view.setUint32(at, part.length);
    out.set(part, at + 4);
    at += 4 + part.length;
  }
  return out;
}

export const suiteText = (ref: SuiteRef) => new TextDecoder().decode(canonicalJson(ref));

const aesKey = (key: Uint8Array<ArrayBuffer>) =>
  crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt", "decrypt"]);
const gcm = (nonce: Uint8Array<ArrayBuffer>, aad: Uint8Array<ArrayBuffer>) =>
  ({ name: "AES-GCM", iv: nonce, additionalData: aad, tagLength: 128 });

/** aes-256-gcm with the 16-byte tag appended. */
export async function seal(
  key: Uint8Array<ArrayBuffer>, nonce: Uint8Array<ArrayBuffer>, plaintext: Uint8Array<ArrayBuffer>,
  aad: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.encrypt(gcm(nonce, aad), await aesKey(key), plaintext));
}

export async function open(
  key: Uint8Array<ArrayBuffer>, nonce: Uint8Array<ArrayBuffer>, ciphertext: Uint8Array<ArrayBuffer>,
  aad: Uint8Array<ArrayBuffer>, reason: BundleInvalid,
): Promise<Uint8Array<ArrayBuffer>> {
  try {
    return new Uint8Array(await crypto.subtle.decrypt(gcm(nonce, aad), await aesKey(key), ciphertext));
  } catch {
    throw invalid(reason);
  }
}

/** strict base64url; a wrong length (when given) is malformed. */
export function bytes(text: string, length?: number): Uint8Array<ArrayBuffer> {
  const decoded = fromBase64url(text);
  if (decoded === undefined || (length !== undefined && decoded.length !== length)) throw invalid("malformed");
  return Uint8Array.from(decoded);
}

/**
 * assumption: json the platform parses but serde_json refuses (a lone surrogate escape,
 * nesting past 128, a duplicate key, `1.0` for an integer) is not refused here.
 */
export function parseJson(input: Uint8Array, failure: BackupError): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input));
  } catch {
    throw failure;
  }
}

// the strict slot parser: what serde accepts for `KeySlot`, normalized as rust re-serializes it
// (unknown fields dropped except inside the closed `SuiteRef`, uuids lowercase hyphenated).

type Fields = Record<string, unknown>;

function fail(): never {
  throw invalid("malformed");
}

const fields = (value: unknown): Fields =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Fields : fail();
const text = (value: unknown) => typeof value === "string" ? value : fail();

/** assumption: a json integer is a safe non-negative integer (above 2^53 cannot round-trip in js). */
const isUint = (value: unknown, max = Number.MAX_SAFE_INTEGER): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= max;
const uint = (value: unknown, max?: number) => isUint(value, max) ? value : fail();

const HYPHENATED = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** the forms rust's `Uuid::parse_str` takes (simple, hyphenated, urn, braced), as lowercase hyphenated text. */
function parseUuid(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const inner = value.startsWith("urn:uuid:") ? value.slice(9) : /^\{.*\}$/s.test(value) ? value.slice(1, -1) : value;
  const ok = HYPHENATED.test(inner) || (inner === value && /^[0-9a-f]{32}$/i.test(value));
  return ok ? uuidText(inner.replaceAll("-", "").toLowerCase()) : undefined;
}

const uuid = (value: unknown) => parseUuid(value) ?? fail();

export function suiteRef(value: unknown): SuiteRef {
  const { id, version, ...rest } = fields(value);
  if (Object.keys(rest).length > 0) fail();
  return { id: text(id), version: uint(version, 0xffff_ffff) };
}

const b64 = (value: unknown, length?: number) => (bytes(text(value), length), value as string);

export function keySlot(value: unknown): KeySlot {
  const f = fields(value);
  if (f.kind !== "recovery_code") fail();
  return {
    kind: "recovery_code", slot_id: uuid(f.slot_id), generation: uint(f.generation), kdf_suite: suiteRef(f.kdf_suite),
    wrap_suite: suiteRef(f.wrap_suite), salt: b64(f.salt, 32), nonce: b64(f.nonce, 12), wrapped_key: b64(f.wrapped_key),
  };
}
