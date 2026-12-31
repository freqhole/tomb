// the signed admission request carried inside the seal, the twin of rust `relay::admission::request`.
// one immutable logical intent names the request and commits to the full text; a separately
// signed delivery view carries the text actually sent, marked when it was shortened, and binds it
// to one seal header. the encoding matches rust's serde output byte for byte.

import { sha256 } from "@noble/hashes/sha256.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import { MAX_FRIEND_AUTHORITY } from "../../devices/schema.js";
import type { DeviceOp } from "../../devices/ops.js";
import { deriveDeviceSet } from "../../devices/replay/index.js";
import { base64url } from "../../identity/foundation/base64url.js";
import type { Signature, Signer } from "../../identity/signing.js";
import { verifySignature } from "../../identity/verify-signature.js";
import { canonicalJson, CanonicalJsonError } from "../../record/canonical.js";
import type { Result } from "../../social/core/contracts.js";
import { readRequestProfile } from "../../social/profile/contact-profile.js";
import {
  DeliverySchema, type AdmissionRefusal, type Carried, type Intent, type Scope, type Text,
} from "./schema.js";

export const ADMISSION_REQUEST_VERSION = 1;
/** the ext key a direct invite or knock request carries its signed intent under. */
export const ADMISSION_EXT_KEY = "haruspex.admission-intent";
const INTENT_DOMAIN = "haruspex/admission-intent/v1";
const TEXT_DOMAIN = "haruspex/admission-text/v1";
const VIEW_DOMAIN = "haruspex/admission-view/v1";
/** the seal frame: version and suite, two selectors, created and deadline as big-endian u64. */
export const ADMISSION_HEADER_BYTES = 2 + 2 * 32 + 2 * 8;
export const MAX_SEALED_BYTES = 16_384;
/** the plaintext room inside one sealed copy: the header, kem output and aead tag come off. */
export const MAX_PLAINTEXT_BYTES = MAX_SEALED_BYTES - ADMISSION_HEADER_BYTES - 32 - 16;
/** the direct request introduction limit, in unicode scalars. */
export const MAX_MESSAGE_CHARS = 1_000;
const MAX_ID_BYTES = 64;
const MAX_APP_BYTES = 128;
const MAX_CODE_BYTES = 256;
/** the longest a signed request stays answerable: 30 days. */
export const MAX_LIFETIME_MS = 2_592_000_000;

/** a validated request copy, ready for the authority's own admission checks. */
export interface Opened {
  readonly intent: Intent;
  readonly shortened: boolean;
  readonly text: Text;
  readonly proof: readonly DeviceOp[];
}

/** what the sender's chooser decided. `wait`: the proof and signed evidence alone do not fit. */
export type Chosen =
  | { readonly kind: "full"; readonly plaintext: Uint8Array }
  | { readonly kind: "shortened"; readonly plaintext: Uint8Array; readonly bioChars: number; readonly messageChars: number }
  | { readonly kind: "wait" };

const utf8 = new TextEncoder();
const refuse = (error: AdmissionRefusal) => ({ ok: false, error }) as const;

// rust's field order; absent options are left out, as serde skips them.
const intentJson = ({ v, id, authority, app, op, role, code, applicant, device, deadlineMs, commitment }: Intent) =>
  ({ v, id, authority, app, op, ...(role && { role }), ...(code !== undefined && { code }), applicant, device, deadlineMs, commitment });

export const intentSigningBytes = (intent: Intent): Uint8Array =>
  canonicalJson({ domain: INTENT_DOMAIN, intent: intentJson(intent) });

/**
 * the request without its signing device: two copies with the same fingerprint are the same
 * request, even when another linked device of the applicant signed one of them.
 */
export function intentFingerprint(intent: Intent): string {
  const { device: _device, ...rest } = intentJson(intent);
  return bytesToHex(sha256(canonicalJson({ domain: INTENT_DOMAIN, intent: rest })));
}

/** the commitment the intent carries; the authority recomputes it from direct full text. */
export const textCommitment = ({ card, message }: Text): string =>
  bytesToHex(sha256(canonicalJson({ domain: TEXT_DOMAIN, card, message })));

export function textValid({ card, message }: Text): boolean {
  if ([...message].length > MAX_MESSAGE_CHARS) return false;
  if (card === null) return true;
  const normal = readRequestProfile(card);
  return normal !== undefined && (["name", "bio", "avatar", "accent"] as const).every(key => normal[key] === card[key]);
}

export function intentValid(intent: Intent, scope: Scope): boolean {
  const bounded = (text: string, max: number) => text.length > 0 && utf8.encode(text).length <= max;
  const op = intent.op === "knock"
    ? intent.code === undefined
    : intent.role === undefined && intent.code !== undefined && bounded(intent.code, MAX_CODE_BYTES);
  return intent.v === ADMISSION_REQUEST_VERSION && op && bounded(intent.id, MAX_ID_BYTES) &&
    /^[\x21-\x7e]+$/.test(intent.id) && bounded(intent.app, MAX_APP_BYTES) &&
    intent.authority === scope.endpoint && intent.app === scope.app && /^[0-9a-f]{64}$/.test(intent.commitment);
}

/** what the transport and the direct request already establish about a carried intent. */
export interface Direct {
  readonly scope: Scope;
  readonly op: Intent["op"];
  readonly role?: Intent["role"];
  readonly code?: string;
  readonly applicant: string;
  readonly device: string;
}

/**
 * checks a carried intent against the authenticated direct request and the full text it carries:
 * the same app, operation, code or role, applicant and transport device, a live deadline within
 * the request lifetime, the device's signature and the text commitment.
 */
export async function verifyCarried(
  { intent, intentSig }: Carried, direct: Direct, text: Text, nowMs: number,
): Promise<Result<Intent, AdmissionRefusal>> {
  if (!intentValid(intent, direct.scope) || !textValid(text) || intent.op !== direct.op ||
      intent.role !== direct.role || intent.code !== direct.code || intent.applicant !== direct.applicant ||
      intent.device !== direct.device) return refuse("schema");
  if (nowMs >= intent.deadlineMs || intent.deadlineMs - nowMs > MAX_LIFETIME_MS) return refuse("time");
  if (!await verifySignature(intent.device, intentSigningBytes(intent), intentSig)) return refuse("signature");
  if (textCommitment(text) !== intent.commitment) return refuse("commitment");
  return { ok: true, value: intent };
}

const viewBytes = (header: Uint8Array, intentSig: Signature, shortened: boolean, { card, message }: Text) =>
  canonicalJson({ domain: VIEW_DOMAIN, sealHeader: base64url(header), intentSig, shortened, card, message });

async function encode(
  intent: Intent, intentSig: Signature, shortened: boolean, text: Text, proof: readonly DeviceOp[],
  header: Uint8Array, sign: Signer["sign"],
): Promise<Uint8Array> {
  const viewSig = await sign(viewBytes(header, intentSig, shortened, text));
  const card = text.card && { name: text.card.name, bio: text.card.bio, avatar: text.card.avatar, accent: text.card.accent };
  return utf8.encode(JSON.stringify({
    v: ADMISSION_REQUEST_VERSION, intent: intentJson(intent), intentSig, shortened,
    ...(card && { card }), message: text.message, proof, viewSig,
  }));
}

/** the longest unicode scalar prefix that fits; the encoded size grows with the prefix. */
async function prefix(text: string, fits: (cut: string) => Promise<boolean>): Promise<string> {
  const scalars = [...text];
  let [low, high] = [0, scalars.length];
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (await fits(scalars.slice(0, mid + 1).join(""))) low = mid + 1;
    else high = mid;
  }
  return scalars.slice(0, low).join("");
}

/**
 * the full text if it fits the final encoding; otherwise the longest bio prefix with the full
 * message, then no bio and the longest message prefix, marked shortened. the intent, its
 * signature and the proof are never cut. `sign` is the applicant device's signer.
 */
export async function chooseRequest(
  intent: Intent, full: Text, proof: readonly DeviceOp[], header: Uint8Array, sign: Signer["sign"],
): Promise<Result<Chosen, AdmissionRefusal>> {
  try {
    if (intent.commitment !== textCommitment(full) || !textValid(full)) return refuse("schema");
    const intentSig = await sign(intentSigningBytes(intent));
    const plaintext = await encode(intent, intentSig, false, full, proof, header, sign);
    if (plaintext.length <= MAX_PLAINTEXT_BYTES) return { ok: true, value: { kind: "full", plaintext } };
    const fullBio = full.card?.bio ?? "";
    const withText = (bio: string, message: string) => {
      // a cut bio is renormalized the same way the authority will check it.
      const card = full.card && (readRequestProfile({ ...full.card, bio }) ?? { ...full.card, bio: null });
      return encode(intent, intentSig, true, { card, message }, proof, header, sign);
    };
    const fits = async (bio: string, message: string) => (await withText(bio, message)).length <= MAX_PLAINTEXT_BYTES;
    if (!await fits("", "")) return { ok: true, value: { kind: "wait" } };
    const [bio, message] = await fits("", full.message)
      ? [await prefix(fullBio, cut => fits(cut, full.message)), full.message]
      : ["", await prefix(full.message, cut => fits("", cut))];
    return {
      ok: true,
      value: {
        kind: "shortened", plaintext: await withText(bio, message),
        bioChars: [...bio].length, messageChars: [...message].length,
      },
    };
  } catch (error) {
    if (error instanceof CanonicalJsonError) return refuse("schema");
    throw error;
  }
}

/**
 * strict decode of one opened plaintext against the exact seal header and scope. duplicate keys,
 * unknown fields, non-integer numbers and unsupported versions are refused before any signature
 * is checked; signatures are checked over the canonical validated intent and view.
 */
export async function decodeRequest(
  plaintext: Uint8Array, header: Uint8Array, scope: Scope,
): Promise<Result<Opened, AdmissionRefusal>> {
  if (plaintext.length > MAX_PLAINTEXT_BYTES || header.length !== ADMISSION_HEADER_BYTES) return refuse("size");
  const parsed = DeliverySchema.safeParse(strictJson(plaintext));
  if (!parsed.success) return refuse("schema");
  const { v, intent, intentSig, shortened, card, message, proof, viewSig } = parsed.data;
  const text: Text = { card: card ?? null, message };
  if (v !== ADMISSION_REQUEST_VERSION || !intentValid(intent, scope) || !textValid(text)) return refuse("schema");
  const deadline = new DataView(header.buffer, header.byteOffset, header.length).getBigUint64(ADMISSION_HEADER_BYTES - 8);
  if (deadline !== BigInt(intent.deadlineMs)) return refuse("binding");
  if (!await verifySignature(intent.device, intentSigningBytes(intent), intentSig) ||
      !await verifySignature(intent.device, viewBytes(header, intentSig, shortened, text), viewSig)) {
    return refuse("signature");
  }
  if (!shortened && textCommitment(text) !== intent.commitment) return refuse("commitment");
  if (proof.length === 0 || proof.length > MAX_FRIEND_AUTHORITY) return refuse("proof");
  try {
    const set = await deriveDeviceSet(intent.applicant, proof);
    const active = set.devices.some(entry => entry.key === intent.device && entry.status === "active");
    if (set.retired || set.rejected.length > 0 || !active) return refuse("proof");
  } catch {
    return refuse("proof");
  }
  return { ok: true, value: { intent, shortened, text, proof } };
}

const TOKEN = /[ \t\n\r]*(?:("(?:[^"\\]|\\.)*")|(?:0|-?[1-9]\d*)(?![.eE\d])|true|false|null|([{}[\]:,]))/y;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

/**
 * parses rust's strict reading of the plaintext: valid utf-8, no repeated key at any depth, only
 * integer numbers and no lone surrogate escape. undefined when any of those fail.
 */
function strictJson(bytes: Uint8Array): unknown {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const value: unknown = JSON.parse(text);
    const objects: (Set<string> | null)[] = [];
    let key = false;
    for (TOKEN.lastIndex = 0; TOKEN.lastIndex < text.trimEnd().length;) {
      const token = TOKEN.exec(text);
      if (token === null) return;
      const [, string, punctuation] = token;
      const top = objects.at(-1);
      if (string !== undefined) {
        const decoded = JSON.parse(string) as string;
        if (LONE_SURROGATE.test(decoded)) return;
        if (key && top) {
          if (top.has(decoded)) return;
          top.add(decoded);
        }
      }
      key = punctuation === "{" || (punctuation === "," && top != null);
      if (punctuation === "{" || punctuation === "[") objects.push(punctuation === "{" ? new Set() : null);
      if (punctuation === "}" || punctuation === "]") objects.pop();
    }
    return value;
  } catch {
    return;
  }
}
