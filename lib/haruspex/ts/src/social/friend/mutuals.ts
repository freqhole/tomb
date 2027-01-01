// mutual friends on requests ("also knows fritzi"), the pure part: the requester's lookup ticket,
// the friend's answer to a query and the asker's batches. a hand-written twin of rust
// `social::friend::mutuals`; both check `rust/fixtures/social/mutuals-ticket.json`.
// no clock, randomness or io here: time, random bytes, keys and device lists are parameters.

import { blake3 } from "@noble/hashes/blake3.js";

import { base64url, fromBase64url } from "../../identity/foundation/base64url.js";
import type { PeerKey } from "../../identity/index.js";
import type { Signer, VerifySignature } from "../../identity/signing.js";
import { canonicalJson } from "../../record/canonical.js";
import { MUTUALS_BATCH, MutualsTicketSchema, type MutualsTicket } from "./schema.js";

export { MUTUALS_BATCH, type MutualsTicket } from "./schema.js";

/** the ext key a ticket rides under, on an app knock and on a direct friend request. */
export const MUTUALS_TICKET_KEY = "haruspex.mutuals";
/** the profile ext namespace that carries the mutuals key, to accepted friends only. */
export const MUTUALS_KEY_NAMESPACE = "haruspex.mutuals-key";
export const MUTUALS_TICKET_MAX_MS = 7 * 24 * 60 * 60 * 1000;
/** items a friend answers per asking friend per hour, dummies included. */
export const MUTUALS_HOURLY_ITEMS = 64;
export const MUTUALS_WINDOW_MS = 60 * 60 * 1000;
/** pending requests the asker considers, oldest first, one per requester. */
export const MUTUALS_MAX_PENDING = 64;

const HANDLE_DOMAIN = new TextEncoder().encode("haruspex mutuals handle v1");
const TICKET_DOMAIN = "haruspex mutuals ticket v1";
// a well-formed key nobody here holds (the RFC 8032 test 1 public key): an item that matched no
// friend is checked against it, so a miss costs one signature check like a match.
const DUMMY_KEY = "ed25519-v1:d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a" as PeerKey;

/** blake3 keyed by the mutuals key over the handle domain and the nonce. */
export function mutualsHandle(key: Uint8Array, nonce: Uint8Array): Uint8Array {
  const input = new Uint8Array(HANDLE_DOMAIN.length + nonce.length);
  input.set(HANDLE_DOMAIN);
  input.set(nonce, HANDLE_DOMAIN.length);
  return blake3(input, { key });
}

/** RFC 8785 bytes the sending device signs; `nonce` is the ticket's base64url text. */
export function ticketSigningBytes(audience: PeerKey, requester: PeerKey, nonce: string, exp: number): Uint8Array {
  return canonicalJson({ domain: TICKET_DOMAIN, audience, requester, nonce, exp });
}

/** a fresh ticket for one request to `audience`; `exp` is capped at seven days from `now`. */
export async function createTicket(input: {
  readonly key: Uint8Array; readonly nonce: Uint8Array; readonly audience: PeerKey; readonly requester: PeerKey;
  readonly signer: Signer; readonly now: number; readonly exp?: number;
}): Promise<MutualsTicket> {
  const nonce = base64url(input.nonce);
  const exp = Math.min(input.exp ?? Number.MAX_SAFE_INTEGER, input.now + MUTUALS_TICKET_MAX_MS);
  const sig = await input.signer.sign(ticketSigningBytes(input.audience, input.requester, nonce, exp));
  return { v: 1, nonce, handle: base64url(mutualsHandle(input.key, input.nonce)), exp, sig: { suite: sig.suite, value: sig.value } };
}

export function readTicket(value: unknown): MutualsTicket | undefined {
  const parsed = MutualsTicketSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** a ticket-shaped dummy from `random` bytes (16 + 32 + 64 + 4), alike in size and form to a real one. */
export function dummyTicket(random: Uint8Array, now: number): MutualsTicket {
  const exp = now + 1 + (new DataView(random.buffer, random.byteOffset + 112, 4).getUint32(0) % MUTUALS_TICKET_MAX_MS);
  return {
    v: 1, nonce: base64url(random.subarray(0, 16)), handle: base64url(random.subarray(16, 48)), exp,
    sig: { suite: "ed25519-v1", value: base64url(random.subarray(48, 112)) },
  };
}
export const DUMMY_TICKET_BYTES = 116;

/** a friend who may be the requester behind a ticket: their current key and live devices. */
export interface MutualsCandidate {
  readonly identity: PeerKey;
  readonly key: Uint8Array;
  readonly devices: readonly PeerKey[];
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  let diff = left.length ^ right.length;
  for (let index = 0; index < Math.min(left.length, right.length); index++) diff |= left[index] ^ right[index];
  return diff === 0;
}

/**
 * the answer to one query from `asker`: true only where an accepted friend other than the asker
 * holds the key behind the handle, one of their live devices signed the ticket for this asker,
 * and `now < exp <= now + 7 days`. every candidate key is tried and at least one signature is
 * checked per item, so a miss costs about what a match does.
 */
export async function answerItems(input: {
  readonly asker: PeerKey; readonly items: readonly MutualsTicket[]; readonly candidates: readonly MutualsCandidate[];
  readonly now: number; readonly verify: VerifySignature;
}): Promise<boolean[]> {
  const known: boolean[] = [];
  for (const item of input.items) {
    const nonce = fromBase64url(item.nonce);
    const handle = fromBase64url(item.handle);
    let match: MutualsCandidate | undefined;
    for (const candidate of input.candidates) {
      if (nonce && handle && candidate.identity !== input.asker && equalBytes(mutualsHandle(candidate.key, nonce), handle)) {
        match ??= candidate;
      }
    }
    const fresh = input.now < item.exp && item.exp <= input.now + MUTUALS_TICKET_MAX_MS;
    let signed = false;
    for (const device of match?.devices.length ? match.devices : [DUMMY_KEY]) {
      const bytes = ticketSigningBytes(input.asker, match?.identity ?? DUMMY_KEY, item.nonce, item.exp);
      if (await input.verify(device, bytes, item.sig) && match !== undefined) {
        signed = true;
        break;
      }
    }
    known.push(signed && fresh);
  }
  return known;
}

/** the hourly item budget per asking friend; past it every item of a query is false. */
export interface MutualsWindow { readonly start: number; readonly used: number }

export function spend(window: MutualsWindow | undefined, now: number, items = MUTUALS_BATCH):
  { readonly allowed: boolean; readonly window: MutualsWindow } {
  const current = window && now - window.start < MUTUALS_WINDOW_MS && now >= window.start ? window : { start: now, used: 0 };
  const used = current.used + items;
  return { allowed: used <= MUTUALS_HOURLY_ITEMS, window: { start: current.start, used } };
}

/** a pending request the asker could look up. */
export interface MutualsPending {
  readonly id: string;
  readonly from: PeerKey;
  readonly receivedAt: number;
  readonly ticket: MutualsTicket;
}

/** at most one ticket per requester (the newest) and at most 64 requests, oldest first, unexpired. */
export function lookupSet(pending: readonly MutualsPending[], now: number): MutualsPending[] {
  const newest = new Map<PeerKey, MutualsPending>();
  for (const request of pending) {
    if (request.ticket.exp <= now) continue;
    const held = newest.get(request.from);
    if (!held || held.receivedAt < request.receivedAt || (held.receivedAt === request.receivedAt && held.id < request.id)) {
      newest.set(request.from, request);
    }
  }
  return [...newest.values()]
    .sort((a, b) => a.receivedAt - b.receivedAt || (a.id < b.id ? -1 : Number(a.id !== b.id)))
    .slice(0, MUTUALS_MAX_PENDING);
}

/**
 * the batches for one friend: real tickets in 16-item queries, each padded with dummies at
 * `slots` positions; `dummy(i)` makes the i-th dummy. each batch lists which request each slot is.
 */
export function batches(requests: readonly MutualsPending[], dummy: (index: number) => MutualsTicket, order: (batch: number) => readonly number[]):
  { readonly items: MutualsTicket[]; readonly requests: (string | undefined)[] }[] {
  const out: { items: MutualsTicket[]; requests: (string | undefined)[] }[] = [];
  let made = 0;
  for (let start = 0; start < requests.length; start += MUTUALS_BATCH) {
    const chunk = requests.slice(start, start + MUTUALS_BATCH);
    const slots = order(out.length);
    const items: MutualsTicket[] = Array.from({ length: MUTUALS_BATCH }, () => dummy(made++));
    const ids: (string | undefined)[] = Array.from({ length: MUTUALS_BATCH }, () => undefined);
    chunk.forEach((request, index) => {
      items[slots[index]] = request.ticket;
      ids[slots[index]] = request.id;
    });
    out.push({ items, requests: ids });
  }
  return out;
}

/** the names shown for "also knows": the host's alias for the friend, else the stored card name. */
export function mutualNames(
  friends: readonly PeerKey[], name: (friend: PeerKey) => string,
): string[] {
  return friends.map(name).sort((a, b) => a < b ? -1 : Number(a > b));
}
