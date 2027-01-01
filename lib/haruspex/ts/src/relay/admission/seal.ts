// the admission seal, the twin of rust `relay::admission` (mod.rs): the frame a relay hub holds
// and the hpke seal inside it. one suite only, rfc 9180 base mode with dhkem(x25519,
// hkdf-sha256), hkdf-sha256 and aes-128-gcm; the frame header is the aead's associated data.
// a relay hub checks the frame against the offer; only the authority opens it.

import { x25519 } from "@noble/curves/ed25519.js";
import { expand, extract } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha256.js";

import type { DeviceOp } from "../../devices/ops.js";
import type { Signer } from "../../identity/signing.js";
import { verifySignature } from "../../identity/verify-signature.js";
import type { Result } from "../../social/core/contracts.js";
import { delegationBytes, recipientBytes, type Offer } from "./offer.js";
import { ADMISSION_HEADER_BYTES, chooseRequest, MAX_LIFETIME_MS, MAX_SEALED_BYTES } from "./request.js";
import type { AdmissionRefusal, Intent, Scope, Text } from "./schema.js";

export const ADMISSION_KIND = "haruspex:admission";
const SEAL_INFO = new TextEncoder().encode("haruspex/admission-seal/v1");
const FRAME_TAG = [1, 1] as const;
const CREATED_OFFSET = 2 + 2 * 32;
const KEM_BYTES = 32;
const TAG_BYTES = 16;

/** supplied by the caller's own trusted state, never copied from an unverified copy. */
export interface Selection {
  readonly scope: Scope;
  readonly recipient: Uint8Array;
  readonly delegation: Uint8Array;
}

/** an operation-scoped view of verified evidence; verify anew after any rotation or async boundary. */
export interface Binding {
  readonly selection: Selection;
  readonly publicKey: Uint8Array;
  readonly validUntilMs: number;
}

export interface KeyPair {
  readonly publicKey: Uint8Array;
  readonly privateKey: Uint8Array;
}

const refuse = (error: AdmissionRefusal) => ({ ok: false, error }) as const;
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, index) => byte === b[index]);

/** the selection a decoded offer names; trusted only as far as the offer's source is. */
export function offerSelection(offer: Offer): Selection | undefined {
  const recipient = recipientBytes(offer.recipient);
  const delegation = delegationBytes(offer.delegation);
  if (recipient === undefined || delegation === undefined) return undefined;
  return { scope: offer.recipient.scope, recipient: sha256(recipient), delegation: sha256(delegation) };
}

/** the recipient and delegation selectors a held copy names, or undefined for a frame too short. */
export function selectors(sealed: Uint8Array): { readonly recipient: Uint8Array; readonly delegation: Uint8Array } | undefined {
  if (sealed.length < ADMISSION_HEADER_BYTES || sealed[0] !== FRAME_TAG[0] || sealed[1] !== FRAME_TAG[1]) return undefined;
  return { recipient: sealed.slice(2, 34), delegation: sealed.slice(34, CREATED_OFFSET) };
}

const u64 = (sealed: Uint8Array, at: number): number | undefined => {
  if (sealed.length < at + 8) return undefined;
  const value = new DataView(sealed.buffer, sealed.byteOffset + at, 8).getBigUint64(0);
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : undefined;
};

/** a held copy's header deadline, or undefined for a frame too short to carry it. */
export const sealedDeadline = (sealed: Uint8Array) => u64(sealed, CREATED_OFFSET + 8);

/** checks the offer's two statements against the selection: same scope, selector and authority signature. */
export async function verifyBinding(selection: Selection, offer: Offer, nowMs: number): Promise<Result<Binding, AdmissionRefusal>> {
  const validUntilMs = Math.min(offer.recipient.validUntilMs, offer.delegation.validUntilMs);
  if (nowMs >= validUntilMs) return refuse("time");
  const statements = [
    [offer.recipient.scope, recipientBytes(offer.recipient), offer.recipientSig, selection.recipient],
    [offer.delegation.scope, delegationBytes(offer.delegation), offer.delegationSig, selection.delegation],
  ] as const;
  for (const [scope, bytes, signature, selector] of statements) {
    if (bytes === undefined) return refuse("binding");
    if (scope.endpoint !== selection.scope.endpoint || scope.app !== selection.scope.app ||
        !same(sha256(bytes), selector) || !await verifySignature(selection.scope.endpoint, bytes, signature)) {
      return refuse("binding");
    }
  }
  return { ok: true, value: { selection, publicKey: offer.recipient.publicKey, validUntilMs } };
}

function header(binding: Binding, createdMs: number, deadlineMs: number, nowMs: number): Result<Uint8Array, AdmissionRefusal> {
  if (createdMs > nowMs || nowMs >= Math.min(deadlineMs, binding.validUntilMs) || deadlineMs - createdMs > MAX_LIFETIME_MS) {
    return refuse("time");
  }
  const bytes = new Uint8Array(ADMISSION_HEADER_BYTES);
  bytes.set(FRAME_TAG);
  bytes.set(binding.selection.recipient, 2);
  bytes.set(binding.selection.delegation, 34);
  const view = new DataView(bytes.buffer);
  view.setBigUint64(CREATED_OFFSET, BigInt(createdMs));
  view.setBigUint64(CREATED_OFFSET + 8, BigInt(deadlineMs));
  return { ok: true, value: bytes };
}

/** structural holding check only; hpke integrity is checked by the authority at open. */
export function checkHeld(binding: Binding, sealed: Uint8Array, nowMs: number): Result<void, AdmissionRefusal> {
  if (sealed.length > MAX_SEALED_BYTES) return refuse("size");
  if (sealed.length < ADMISSION_HEADER_BYTES + KEM_BYTES + TAG_BYTES) return refuse("frame");
  const created = u64(sealed, CREATED_OFFSET);
  const deadline = sealedDeadline(sealed);
  if (created === undefined || deadline === undefined) return refuse("frame");
  const expected = header(binding, created, deadline, nowMs);
  if (!expected.ok) return expected;
  if (!same(sealed.subarray(0, ADMISSION_HEADER_BYTES), expected.value)) return refuse("frame");
  return { ok: true, value: undefined };
}

async function encode(binding: Binding, plaintext: Uint8Array, head: Uint8Array): Promise<Result<Uint8Array, AdmissionRefusal>> {
  try {
    const { enc, ciphertext } = await hpkeSeal(binding.publicKey, SEAL_INFO, head, plaintext);
    if (enc.length !== KEM_BYTES || ciphertext.length !== plaintext.length + TAG_BYTES) return refuse("crypto");
    const sealed = new Uint8Array(head.length + enc.length + ciphertext.length);
    sealed.set(head);
    sealed.set(enc, head.length);
    sealed.set(ciphertext, head.length + enc.length);
    return { ok: true, value: sealed };
  } catch {
    return refuse("crypto");
  }
}

/** seals `plaintext` under the binding's recipient key, between `createdMs` and `deadlineMs`. */
export async function seal(
  binding: Binding, plaintext: Uint8Array, createdMs: number, deadlineMs: number, nowMs: number,
): Promise<Result<Uint8Array, AdmissionRefusal>> {
  if (plaintext.length > MAX_SEALED_BYTES - ADMISSION_HEADER_BYTES - KEM_BYTES - TAG_BYTES) return refuse("size");
  const head = header(binding, createdMs, deadlineMs, nowMs);
  if (!head.ok) return head;
  const sealed = await encode(binding, plaintext, head.value);
  if (!sealed.ok) return sealed;
  const held = checkHeld(binding, sealed.value, nowMs);
  return held.ok ? sealed : held;
}

/**
 * the applicant's sealed copy of one request: the full text when it fits, else the bio and then
 * the message cut and the copy marked shortened; undefined when even the device proof and signed
 * evidence alone do not fit. the header deadline is the intent's own.
 */
export async function sealRequest(
  binding: Binding, intent: Intent, text: Text, proof: readonly DeviceOp[], sign: Signer["sign"], nowMs: number,
): Promise<Result<{ readonly sealed: Uint8Array; readonly shortened: boolean } | undefined, AdmissionRefusal>> {
  const head = header(binding, nowMs, intent.deadlineMs, nowMs);
  if (!head.ok) return head;
  const chosen = await chooseRequest(intent, text, proof, head.value, sign);
  if (!chosen.ok) return chosen;
  if (chosen.value.kind === "wait") return { ok: true, value: undefined };
  const sealed = await encode(binding, chosen.value.plaintext, head.value);
  if (!sealed.ok) return sealed;
  const held = checkHeld(binding, sealed.value, nowMs);
  if (!held.ok) return held;
  return { ok: true, value: { sealed: sealed.value, shortened: chosen.value.kind === "shortened" } };
}

/** `keyPair` comes from trusted host key storage, never from an offer or a held copy. */
export async function openSealed(
  binding: Binding, keyPair: KeyPair, sealed: Uint8Array, nowMs: number,
): Promise<Result<Uint8Array, AdmissionRefusal>> {
  const held = checkHeld(binding, sealed, nowMs);
  if (!held.ok) return held;
  if (!same(keyPair.publicKey, binding.publicKey)) return refuse("binding");
  const head = sealed.subarray(0, ADMISSION_HEADER_BYTES);
  const enc = sealed.subarray(ADMISSION_HEADER_BYTES, ADMISSION_HEADER_BYTES + KEM_BYTES);
  try {
    return { ok: true, value: await hpkeOpen(keyPair.privateKey, enc, SEAL_INFO, head, sealed.subarray(ADMISSION_HEADER_BYTES + KEM_BYTES)) };
  } catch {
    return refuse("crypto");
  }
}

// rfc 9180 for the one suite: kem 0x0020, kdf 0x0001, aead 0x0001, base mode, sequence 0 only.

const utf8 = (text: string) => new TextEncoder().encode(text);
function concat(...parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
const i2osp = (value: number, length: number) =>
  Uint8Array.from({ length }, (_, index) => (value >> (8 * (length - 1 - index))) & 0xff);
const KEM_SUITE = concat(utf8("KEM"), i2osp(0x20, 2));
const HPKE_SUITE = concat(utf8("HPKE"), i2osp(0x20, 2), i2osp(1, 2), i2osp(1, 2));
const VERSION = utf8("HPKE-v1");
const EMPTY = new Uint8Array();

const labeledExtract = (suite: Uint8Array, salt: Uint8Array, label: string, ikm: Uint8Array) =>
  extract(sha256, concat(VERSION, suite, utf8(label), ikm), salt);
const labeledExpand = (suite: Uint8Array, prk: Uint8Array, label: string, info: Uint8Array, length: number) =>
  expand(sha256, prk, concat(i2osp(length, 2), VERSION, suite, utf8(label), info), length);

/** rfc 9180 `DeriveKeyPair` for dhkem(x25519, hkdf-sha256). */
export function deriveKeyPair(ikm: Uint8Array): KeyPair {
  const privateKey = labeledExpand(KEM_SUITE, labeledExtract(KEM_SUITE, EMPTY, "dkp_prk", ikm), "sk", EMPTY, 32);
  return { privateKey, publicKey: x25519.getPublicKey(privateKey) };
}

/** a fresh sealing keypair for the first suite, as rust `generate_keypair`. */
export const generateKeyPair = (): KeyPair => deriveKeyPair(crypto.getRandomValues(new Uint8Array(32)));

function sharedSecret(dh: Uint8Array, enc: Uint8Array, publicKey: Uint8Array) {
  const prk = labeledExtract(KEM_SUITE, EMPTY, "eae_prk", dh);
  return labeledExpand(KEM_SUITE, prk, "shared_secret", concat(enc, publicKey), 32);
}

async function keySchedule(shared: Uint8Array, info: Uint8Array) {
  const context = concat(
    new Uint8Array([0]), labeledExtract(HPKE_SUITE, EMPTY, "psk_id_hash", EMPTY),
    labeledExtract(HPKE_SUITE, EMPTY, "info_hash", info),
  );
  const secret = labeledExtract(HPKE_SUITE, shared, "secret", EMPTY);
  const key = await crypto.subtle.importKey(
    "raw", concat(labeledExpand(HPKE_SUITE, secret, "key", context, 16)), "AES-GCM", false, ["encrypt", "decrypt"],
  );
  return { key, nonce: concat(labeledExpand(HPKE_SUITE, secret, "base_nonce", context, 12)) };
}

/** single-shot base-mode seal; `ikmE` is for the rfc vectors only. */
export async function hpkeSeal(
  publicKey: Uint8Array, info: Uint8Array, aad: Uint8Array, plaintext: Uint8Array,
  ikmE: Uint8Array = crypto.getRandomValues(new Uint8Array(32)),
): Promise<{ readonly enc: Uint8Array; readonly ciphertext: Uint8Array }> {
  const ephemeral = deriveKeyPair(ikmE);
  const shared = sharedSecret(x25519.getSharedSecret(ephemeral.privateKey, publicKey), ephemeral.publicKey, publicKey);
  const { key, nonce } = await keySchedule(shared, info);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: concat(aad), tagLength: 128 }, key, concat(plaintext),
  );
  return { enc: ephemeral.publicKey, ciphertext: new Uint8Array(ciphertext) };
}

/** single-shot base-mode open; throws on any failure. */
export async function hpkeOpen(
  privateKey: Uint8Array, enc: Uint8Array, info: Uint8Array, aad: Uint8Array, ciphertext: Uint8Array,
): Promise<Uint8Array> {
  const shared = sharedSecret(x25519.getSharedSecret(privateKey, enc), enc, x25519.getPublicKey(privateKey));
  const { key, nonce } = await keySchedule(shared, info);
  return new Uint8Array(await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: nonce, additionalData: concat(aad), tagLength: 128 }, key, concat(ciphertext),
  ));
}
