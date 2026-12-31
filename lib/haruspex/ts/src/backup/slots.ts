// passkey and recovery-code slots (contracts 4.1 to 4.3): one derivation for both paths, the
// recovery code's text form, and wrapping and unwrapping the dataset key. hkdf and aes-gcm are
// WebCrypto `subtle`; sha-256 is `@noble/hashes` so the code text parses synchronously.

import { sha256 } from "@noble/hashes/sha256.js";

import { base64url } from "../identity/foundation/base64url.js";
import { hexEncode } from "../identity/foundation/hex.js";
import {
  AES_GCM, BackupError, bytes, HKDF_SHA256, invalid, isSuite, open, seal, suite, suiteText, tuple, uuidFrom,
  type BackupRng, type BundleInvalid, type KeySlot,
} from "./bundle.js";

/** the PRF label of generation 1; its sha-256 is the PRF input and every hkdf salt here. */
export const BACKUP_LABEL = "haruspex/backup/v1";
const LOCATOR_INFO = "haruspex/backup/locator/v1";
const PASSKEY_WRAP_INFO = "haruspex/dataset-key/v1/passkey-wrap";
const RECOVERY_WRAP_INFO = "haruspex/dataset-key/v1/recovery-wrap";
const RECOVERY_SEED_INFO = "haruspex/backup/recovery-seed/v1";
const BACKUP_KEY_WRAP_INFO = "haruspex/backup/backup-key-wrap/v1";
const SLOT_AAD = "haruspex-key-slot";
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_CHARS = 52;
const CHECK_CHARS = 4;

const PRF_SALT = sha256(new TextEncoder().encode(BACKUP_LABEL));
const PRF_SALT_TEXT = base64url(PRF_SALT);

/** `SHA-256(BACKUP_LABEL)`: the passkey PRF input (`eval.first`) and the slots' salt. */
export const prfSalt = () => Uint8Array.from(PRF_SALT);

async function hkdf32(ikm: Uint8Array<ArrayBuffer>, info: string): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const params = { name: "HKDF", hash: "SHA-256", salt: prfSalt(), info: new TextEncoder().encode(info) };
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

/** what opens a slot: a passkey's PRF output for `eval.first = prfSalt()`, or a recovery code. */
export type Unlock =
  | { kind: "passkey"; credential_id: string; rp_id: string; prf_output: Uint8Array<ArrayBuffer> }
  | { kind: "recovery_code"; code: Uint8Array<ArrayBuffer> };

const seed = (unlock: Unlock) =>
  unlock.kind === "passkey" ? Promise.resolve(unlock.prf_output) : hkdf32(unlock.code, RECOVERY_SEED_INFO);

/** the relay target of this credential's bundle: `locator:<hex>`. */
export const locator = async (unlock: Unlock) =>
  `locator:${hexEncode(await hkdf32(await seed(unlock), LOCATOR_INFO))}`;

const kek = async (unlock: Unlock) =>
  hkdf32(await seed(unlock), unlock.kind === "passkey" ? PASSKEY_WRAP_INFO : RECOVERY_WRAP_INFO);

/** the recovery slot's wrap key for `code`: what a device keeps to seal new files without the code. */
export const recoveryWrapKey = (code: Uint8Array<ArrayBuffer>) => kek({ kind: "recovery_code", code });

/** the key that seals the backup key's signer seed into `backup_key.wrapped`. */
export const backupKeyWrapKey = async (code: Uint8Array<ArrayBuffer>) =>
  hkdf32(await seed({ kind: "recovery_code", code }), BACKUP_KEY_WRAP_INFO);

const slotAad = (slotId: string, kind: string, generation: number) =>
  tuple([SLOT_AAD, slotId, kind, String(generation), suiteText(suite(AES_GCM))]);

async function wrap(
  wrapping: Uint8Array<ArrayBuffer>, kind: Unlock["kind"], generation: number, key: Uint8Array<ArrayBuffer>,
  rng: BackupRng,
) {
  const slot_id = uuidFrom(rng.draw(16));
  const nonce = rng.draw(12);
  return {
    slot_id, generation, wrap_suite: suite(AES_GCM), nonce: base64url(nonce),
    wrapped_key: base64url(await seal(wrapping, nonce, key, slotAad(slot_id, kind, generation))),
  };
}

/** a recovery-code slot from the stored wrap key; draws the slot id then the nonce, as `addSlot`. */
export const recoverySlot = async (
  wrapKey: Uint8Array<ArrayBuffer>, generation: number, key: Uint8Array<ArrayBuffer>, rng: BackupRng,
): Promise<KeySlot> => ({
  kind: "recovery_code", ...await wrap(wrapKey, "recovery_code", generation, key, rng),
  kdf_suite: suite(HKDF_SHA256), salt: PRF_SALT_TEXT,
});

/** wraps `key` for `unlock`. draws the slot id (16 bytes, as a v4 uuid) then the nonce. */
export async function addSlot(
  unlock: Unlock, generation: number, key: Uint8Array<ArrayBuffer>, rng: BackupRng,
): Promise<KeySlot> {
  if (unlock.kind === "recovery_code") return recoverySlot(await kek(unlock), generation, key, rng);
  return {
    kind: "passkey", ...await wrap(await kek(unlock), unlock.kind, generation, key, rng),
    credential_id: unlock.credential_id, rp_id: unlock.rp_id, prf_suite: suite(HKDF_SHA256), prf_salt: PRF_SALT_TEXT,
  };
}

/** unwraps the dataset key from the first slot of `slots` that `unlock` opens. */
export async function openSlot(slots: readonly KeySlot[], unlock: Unlock): Promise<Uint8Array<ArrayBuffer>> {
  const wrapping = await kek(unlock);
  let failure: BundleInvalid = "no_slot";
  for (const slot of slots) {
    let kdf;
    let salt;
    if (slot.kind === "passkey" && unlock.kind === "passkey" &&
        slot.credential_id === unlock.credential_id && slot.rp_id === unlock.rp_id) {
      [kdf, salt] = [slot.prf_suite, slot.prf_salt];
    } else if (slot.kind === "recovery_code" && unlock.kind === "recovery_code") {
      [kdf, salt] = [slot.kdf_suite, slot.salt];
    } else {
      continue;
    }
    if (!isSuite(kdf, HKDF_SHA256) || !isSuite(slot.wrap_suite, AES_GCM)) {
      failure = "unknown_suite";
      continue;
    }
    if (salt !== PRF_SALT_TEXT) {
      failure = "malformed";
      continue;
    }
    const aad = slotAad(slot.slot_id, slot.kind, slot.generation);
    let key;
    try {
      key = await open(wrapping, bytes(slot.nonce, 12), bytes(slot.wrapped_key), aad, "wrong_key");
    } catch {
      failure = "wrong_key";
      continue;
    }
    if (key.length !== 32) throw invalid("malformed");
    return key;
  }
  throw invalid(failure);
}
