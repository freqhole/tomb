// the `.haruspex-backup` file, v1, the ts twin of rust's `backup/file.rs`: one recovery-code slot
// (generation 1) wraps a fresh dataset key, and one aes-256-gcm-v1 operation seals the canonical
// plaintext under `tuple("haruspex-backup-file/v1", canonical_json(header))`, where the header is
// the outer object without `ciphertext`. a relay hub copy is these same bytes.
//
// sealing takes the stored recovery wrap key, never the code, so a device that keeps only the
// maintenance material can seal new snapshots. draw order (the shared fixtures depend on it):
// dataset key 32, bundle id 16, slot id 16, slot nonce 12, payload nonce 12.

import { base64url } from "../identity/foundation/base64url.js";
import type { BackupScope } from "../peer/codegen/schema.js";
import { canonicalJson } from "../record/canonical.js";
import {
  AES_GCM, BackupError, bytes, invalid, isSuite, keySlot, open, seal, suite, suiteRef, tuple, uuidFrom,
  type BackupRng,
} from "./bundle.js";
import { parseJson } from "./import.js";
import { openSlot, recoverySlot } from "./slots.js";

export const FILE_FORMAT = "haruspex-backup-file";
export const FILE_V = 1;
const FILE_AAD = "haruspex-backup-file/v1";
/** json nesting depth of the plaintext, root at 1, a scalar counting as a level (as rust's `json_depth`). */
export const FILE_MAX_DEPTH = 16;
const MIB = 1_048_576;
/** byte caps per scope: the file on disk and its decrypted canonical json. */
export const FILE_CAPS: Record<BackupScope, { file: number; plaintext: number }> = {
  small: { file: 6 * MIB, plaintext: 4 * MIB },
  full: { file: 44 * MIB, plaintext: 32 * MIB },
};
const TAG = 16;
const OUTER_KEYS = "bundle_id,ciphertext,ciphertext_suite,format,nonce,scope,slot,v";
const SLOT_KEYS = "generation,kdf_suite,kind,nonce,salt,slot_id,wrap_suite,wrapped_key";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** stops counting past `FILE_MAX_DEPTH`. */
function jsonDepth(value: unknown, at = 1): number {
  if (at > FILE_MAX_DEPTH || value === null || typeof value !== "object") return at;
  return Object.values(value).reduce<number>((deepest, item) => Math.max(deepest, jsonDepth(item, at + 1)), at);
}

const tooLarge = (length: number, cap: number) =>
  new BackupError({ code: "bundle_too_large", dataset: null, bytes: length, cap });

const headerAad = (header: unknown) =>
  tuple([FILE_AAD, new TextDecoder().decode(canonicalJson(header))]);

const sameBytes = (left: Uint8Array, right: Uint8Array) =>
  left.length === right.length && left.every((byte, at) => byte === right[at]);

/** `undefined` when `value` has no canonical form (a lone surrogate, a non-finite number). */
function canonical(value: unknown): Uint8Array<ArrayBuffer> | undefined {
  try {
    return Uint8Array.from(canonicalJson(value));
  } catch {
    return undefined;
  }
}

const closed = (value: unknown, keys: string): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join() === keys;

/** seals `plaintext` (the closed payload object) into file bytes under the stored recovery wrap key. */
export async function sealFile(
  plaintext: unknown, scope: BackupScope, wrapKey: Uint8Array<ArrayBuffer>, rng: BackupRng,
): Promise<Uint8Array<ArrayBuffer>> {
  const text = jsonDepth(plaintext) > FILE_MAX_DEPTH ? undefined : canonical(plaintext);
  if (text === undefined) throw invalid("dataset_invalid");
  const caps = FILE_CAPS[scope];
  if (text.length > caps.plaintext) throw tooLarge(text.length, caps.plaintext);
  const key = rng.draw(32);
  try {
    const bundle_id = uuidFrom(rng.draw(16));
    const slot = await recoverySlot(wrapKey, 1, key, rng);
    const nonce = rng.draw(12);
    const header = {
      format: FILE_FORMAT, v: FILE_V, scope, bundle_id, ciphertext_suite: suite(AES_GCM), slot, nonce: base64url(nonce),
    };
    const ciphertext = await seal(key, nonce, text, headerAad(header));
    const file = Uint8Array.from(canonicalJson({ ...header, ciphertext: base64url(ciphertext) }));
    if (file.length > caps.file) throw tooLarge(file.length, caps.file);
    return file;
  } finally {
    key.fill(0);
  }
}

/**
 * the strict envelope reader: the full-tier length before parsing, a closed outer object and slot,
 * exact canonical bytes, known format, version and suites, the ciphertext length before decoding,
 * then the slot and the authenticated payload. the payload's allowlist is the importer's job; this
 * returns its canonical json value only.
 */
export async function openFile(
  input: Uint8Array, code: Uint8Array<ArrayBuffer>,
): Promise<{ scope: BackupScope; payload: unknown }> {
  if (input.length > FILE_CAPS.full.file) throw tooLarge(input.length, FILE_CAPS.full.file);
  const malformed = invalid("malformed");
  const value = parseJson(input, malformed) as Record<string, unknown> | null;
  if (value === null || typeof value !== "object" || Array.isArray(value) || value.format !== FILE_FORMAT) {
    throw malformed;
  }
  if (value.v !== FILE_V) throw invalid("unsupported_version");
  const { scope, bundle_id, ciphertext_suite, slot, nonce, ciphertext } = value;
  if (!closed(value, OUTER_KEYS) || (scope !== "small" && scope !== "full") || typeof bundle_id !== "string" ||
      !UUID_V4.test(bundle_id) || typeof ciphertext !== "string" || !closed(slot, SLOT_KEYS) ||
      slot.kind !== "recovery_code" || slot.generation !== 1 || typeof slot.slot_id !== "string" ||
      !UUID_V4.test(slot.slot_id)) {
    throw malformed;
  }
  const parsedSlot = keySlot(slot);
  const suiteOf = suiteRef(ciphertext_suite);
  const payloadNonce = bytes(nonce as string, 12);
  bytes(slot.wrapped_key as string, 32 + TAG);
  const encoded = canonical(value);
  if (encoded === undefined || !sameBytes(encoded, input)) throw malformed;
  const caps = FILE_CAPS[scope];
  if (input.length > caps.file) throw tooLarge(input.length, caps.file);
  if (!isSuite(suiteOf, AES_GCM)) throw invalid("unknown_suite");
  const most = caps.plaintext + TAG;
  if (ciphertext.length < Math.ceil(TAG * 4 / 3) || ciphertext.length > Math.ceil(most * 4 / 3)) throw malformed;
  const sealed = bytes(ciphertext);
  if (sealed.length < TAG || sealed.length > most) throw malformed;
  const key = await openSlot([parsedSlot], { kind: "recovery_code", code });
  const { ciphertext: _, ...header } = value;
  let plain;
  try {
    plain = await open(key, payloadNonce, sealed, headerAad(header), "tampered");
  } finally {
    key.fill(0);
  }
  if (plain.length > caps.plaintext) throw tooLarge(plain.length, caps.plaintext);
  const failure = invalid("dataset_invalid");
  const payload = parseJson(plain, failure);
  const again = jsonDepth(payload) > FILE_MAX_DEPTH ? undefined : canonical(payload);
  if (again === undefined || !sameBytes(again, plain)) throw failure;
  return { scope, payload };
}
