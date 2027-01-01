// the recovery code (contracts 4.1 to 4.3): its text form, the keys it derives (slot wrap key,
// copy locator, backup key wrap key), and wrapping and unwrapping the file's dataset key. hkdf
// and aes-gcm are WebCrypto `subtle`; sha-256 is `@noble/hashes` so the code text parses
// synchronously.

import { sha256 } from "@noble/hashes/sha256.js";

import { base64url } from "../identity/foundation/base64url.js";
import { hexEncode } from "../identity/foundation/hex.js";
import {
  AES_GCM, BackupError, bytes, HKDF_SHA256, invalid, isSuite, open, seal, suite, suiteText, tuple, uuidFrom,
  type BackupRng, type KeySlot,
} from "./bundle.js";

/** the label of generation 1; its sha-256 is every hkdf salt here and the slot's `salt`. */
const BACKUP_LABEL = "haruspex/backup/v1";
const LOCATOR_INFO = "haruspex/backup/locator/v1";
const RECOVERY_WRAP_INFO = "haruspex/dataset-key/v1/recovery-wrap";
const RECOVERY_SEED_INFO = "haruspex/backup/recovery-seed/v1";
const BACKUP_KEY_WRAP_INFO = "haruspex/backup/backup-key-wrap/v1";
const SLOT_AAD = "haruspex-key-slot";
const SLOT_KIND = "recovery_code";
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_CHARS = 52;
const CHECK_CHARS = 4;

const PRF_SALT = sha256(new TextEncoder().encode(BACKUP_LABEL));
const PRF_SALT_TEXT = base64url(PRF_SALT);

async function hkdf32(ikm: Uint8Array<ArrayBuffer>, info: string): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const params = { name: "HKDF", hash: "SHA-256", salt: Uint8Array.from(PRF_SALT), info: new TextEncoder().encode(info) };
  return new Uint8Array(await crypto.subtle.deriveBits(params, key, 256));
}

/** the first `chars * 5` bits of `input`, most significant first, zero padded at the end. */
function crockford(input: Uint8Array, chars: number): string {
  const bit = (at: number) => at >> 3 < input.length ? input[at >> 3] >> (7 - at % 8) & 1 : 0;
  let out = "";
  for (let index = 0; index < chars; index++) {
    let value = 0;
    for (let at = 0; at < 5; at++) value = value << 1 | bit(index * 5 + at);
    out += CROCKFORD[value];
  }
  return out;
}

const check = (code: Uint8Array) => crockford(sha256(code).subarray(0, 3), CHECK_CHARS);

/** a 256-bit recovery code. high entropy, so it is stretched only by one hkdf (contracts 4.2). */
export const generateRecoveryCode = (rng: BackupRng) => rng.draw(32);

/**
 * 52 crockford base32 characters of the code, then 4 of the first 20 bits of its sha-256, shown
 * as 14 groups of 4 joined by `-`.
 */
export const recoveryCodeText = (code: Uint8Array) =>
  (crockford(code, CODE_CHARS) + check(code)).match(/.{4}/g)!.join("-");

/**
 * normalises (upper case, no `-` or spaces, `O` to `0`, `I` and `L` to `1`) and verifies the
 * check group before any kdf runs.
 */
export function parseRecoveryCode(text: string): Uint8Array<ArrayBuffer> {
  const failure = new BackupError({ code: "recovery_code_invalid" });
  const values: number[] = [];
  for (const char of text) {
    if (char === "-" || char === " ") continue;
    const upper = /^[a-z]$/.test(char) ? char.toUpperCase() : char;
    const value = upper === "O" ? 0 : upper === "I" || upper === "L" ? 1 : CROCKFORD.indexOf(upper);
    if (value < 0 || upper.length !== 1) throw failure;
    values.push(value);
  }
  if (values.length !== CODE_CHARS + CHECK_CHARS) throw failure;
  const out = new Uint8Array(33);
  for (let at = 0; at < CODE_CHARS * 5; at++) {
    out[at >> 3] |= (values[Math.floor(at / 5)] >> (4 - at % 5) & 1) << (7 - at % 8);
  }
  const code = out.slice(0, 32);
  const given = values.slice(CODE_CHARS).map(value => CROCKFORD[value]).join("");
  if (out[32] !== 0 || check(code) !== given) throw failure;
  return code;
}

const seed = (code: Uint8Array<ArrayBuffer>) => hkdf32(code, RECOVERY_SEED_INFO);

/** the relay target of this code's copies: `locator:<hex>`. */
export const locator = async (code: Uint8Array<ArrayBuffer>) =>
  `locator:${hexEncode(await hkdf32(await seed(code), LOCATOR_INFO))}`;

/** the recovery slot's wrap key for `code`: what a device keeps to seal new files without the code. */
export const recoveryWrapKey = async (code: Uint8Array<ArrayBuffer>) => hkdf32(await seed(code), RECOVERY_WRAP_INFO);

/** the key that seals the backup key's signer seed into `backup_key.wrapped`. */
export const backupKeyWrapKey = async (code: Uint8Array<ArrayBuffer>) =>
  hkdf32(await seed(code), BACKUP_KEY_WRAP_INFO);

const slotAad = (slotId: string, generation: number) =>
  tuple([SLOT_AAD, slotId, SLOT_KIND, String(generation), suiteText(suite(AES_GCM))]);

/**
 * a recovery-code slot wrapping `key` under the stored wrap key; draws the slot id (16 bytes, as a
 * v4 uuid) then the nonce.
 */
export async function recoverySlot(
  wrapKey: Uint8Array<ArrayBuffer>, generation: number, key: Uint8Array<ArrayBuffer>, rng: BackupRng,
): Promise<KeySlot> {
  const slot_id = uuidFrom(rng.draw(16));
  const nonce = rng.draw(12);
  const wrapped_key = base64url(await seal(wrapKey, nonce, key, slotAad(slot_id, generation)));
  return {
    kind: SLOT_KIND, slot_id, generation, wrap_suite: suite(AES_GCM), nonce: base64url(nonce), wrapped_key,
    kdf_suite: suite(HKDF_SHA256), salt: PRF_SALT_TEXT,
  };
}

/** unwraps the dataset key from `slot` with `code`. */
export async function openSlot(slot: KeySlot, code: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  if (!isSuite(slot.kdf_suite, HKDF_SHA256) || !isSuite(slot.wrap_suite, AES_GCM)) throw invalid("unknown_suite");
  if (slot.salt !== PRF_SALT_TEXT) throw invalid("malformed");
  const aad = slotAad(slot.slot_id, slot.generation);
  const key = await open(
    await recoveryWrapKey(code), bytes(slot.nonce, 12), bytes(slot.wrapped_key), aad, "wrong_key",
  );
  if (key.length !== 32) throw invalid("malformed");
  return key;
}
