// mutual friends on requests ("also knows fritzi") through the peer: the own mutuals key (synced
// between own devices, sent to accepted friends only, made new on remove or block), the ticket on
// outgoing requests, asking friends about pending incoming requests, and answering a friend's query.
// answers live in memory only; a restart may ask a friend once more.

import { base64url, fromBase64url } from "../../../identity/foundation/base64url.js";
import type { PeerKey } from "../../../identity/index.js";
import { verifySignature } from "../../../identity/verify-signature.js";
import { logger } from "../../../log.js";
import type { KindEntry } from "../../../protocol/messages.js";
import { decodeWithRegistry, encodeMessageWithRegistry } from "../../../protocol/codec.js";
import { reserveHaruspexKinds } from "../../../protocol/registry.js";
import type { SocialSnapshot } from "../../../social/core/contracts.js";
import { UnixMillisSchema } from "../../../social/core/primitives.js";
import { liveEdge } from "../../../social/friend/edge.js";
import {
  answerItems, batches, createTicket, DUMMY_TICKET_BYTES, dummyTicket, lookupSet, MUTUALS_KEY_NAMESPACE,
  MUTUALS_TICKET_KEY, readTicket, spend, type MutualsCandidate, type MutualsPending, type MutualsWindow,
} from "../../../social/friend/mutuals.js";
import {
  MUTUALS_BATCH, MUTUALS_QUERY, MUTUALS_REPLY, MutualsKeyExtSchema, MutualsQuerySchema, MutualsReplySchema,
  type MutualsQuery, type MutualsReply, type MutualsTicket,
} from "../../../social/friend/schema.js";
import type { Stream } from "../../../transport/ports.js";
import type { CoreContext } from "../context.js";
import { dialIdentity, targets } from "../devices/dial.js";
import { isFriend } from "../devices/directory.js";
import { DEFAULT_RECORD_LIMITS } from "../../../record/extra.js";
import { FRIEND_EXT_KIND } from "./rules.js";

const log = logger("peer.mutuals");
export const MUTUALS_KINDS = reserveHaruspexKinds<KindEntry<MutualsQuery | MutualsReply>>([
  { ty: MUTUALS_QUERY, request: true, max_v: 1, encode: MutualsQuerySchema.parse, decode: MutualsQuerySchema.parse },
  { ty: MUTUALS_REPLY, request: false, max_v: 1, encode: MutualsReplySchema.parse, decode: MutualsReplySchema.parse },
]);
const kinds = MUTUALS_KINDS;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const REPLY_TIMEOUT_MS = 5_000;
const MAX_QUERY_BYTES = 64 * 1024;
const random = (length: number) => crypto.getRandomValues(new Uint8Array(length));

interface State {
  /** per pending request: the friends asked so far and those who said yes. */
  readonly asked: Map<string, { readonly from: PeerKey; readonly friends: Set<PeerKey>; readonly yes: Set<PeerKey> }>;
  /** items this peer sent to and answered for each friend this hour. */
  readonly sent: Map<PeerKey, MutualsWindow>;
  readonly answered: Map<PeerKey, MutualsWindow>;
  readonly asking: Set<PeerKey>;
  key?: Promise<string>;
}
const states = new WeakMap<CoreContext, State>();
function state(ctx: CoreContext): State {
  let entry = states.get(ctx);
  if (!entry) states.set(ctx, entry = { asked: new Map(), sent: new Map(), answered: new Map(), asking: new Set() });
  return entry;
}

/** the own mutuals key, made on first use and synced to the own devices. */
export function ownMutualsKey(ctx: CoreContext): Promise<string> {
  if (ctx.mutualsKey !== undefined) return Promise.resolve(ctx.mutualsKey);
  const entry = state(ctx);
  return entry.key ??= ctx.writeSyncFields("own_profile", { mutuals_key: base64url(random(32)) })
    .then(() => ctx.mutualsKey ?? Promise.reject(new Error("mutuals key not stored")))
    .finally(() => { entry.key = undefined; });
}

/** a new key after a remove or block: a former friend then holds only a dead one. */
export async function rotateMutualsKey(ctx: CoreContext): Promise<void> {
  await ctx.writeSyncFields("own_profile", { mutuals_key: base64url(random(32)) });
}

/** the profile ext entry an accepted friend gets. */
export async function mutualsKeyExt(ctx: CoreContext) {
  return { [MUTUALS_KEY_NAMESPACE]: { v: 1, key: await ownMutualsKey(ctx) } };
}

/** the ext entry carrying a fresh lookup ticket for a request to `audience`. */
export async function mutualsTicketExt(ctx: CoreContext, audience: PeerKey, exp?: number): Promise<Record<string, MutualsTicket>> {
  const key = fromBase64url(await ownMutualsKey(ctx));
  if (!key) return {};
  const ticket = await createTicket({
    key, nonce: random(16), audience, requester: ctx.key, signer: ctx.options.signer, now: ctx.clock.now(), exp,
  });
  return { [MUTUALS_TICKET_KEY]: ticket };
}

/** a friend's current mutuals key from their stored profile ext, if it is well formed. */
export function friendMutualsKey(ext: unknown): Uint8Array | undefined {
  const value = typeof ext === "object" && ext !== null && !Array.isArray(ext)
    ? (ext as Record<string, unknown>)[MUTUALS_KEY_NAMESPACE] : undefined;
  const parsed = MutualsKeyExtSchema.safeParse(value);
  return parsed.success ? fromBase64url(parsed.data.key) : undefined;
}

/** each pending request's friends who said they know the requester. */
export function mutualFriends(ctx: CoreContext): ReadonlyMap<string, readonly PeerKey[]> {
  return new Map([...state(ctx).asked].flatMap(([id, { yes }]) => yes.size ? [[id, [...yes]]] : []));
}

function pendingLookups(snapshot: SocialSnapshot, now: number): MutualsPending[] {
  const friends = new Set(snapshot.edges.filter(edge => edge.deleted_at == null && isFriend(edge.status)).map(edge => edge.peer_key));
  return lookupSet(snapshot.pendingRequests.flatMap(request => {
    const ticket = request.deleted_at == null && request.status === "pending" && request.relayed_by == null &&
      (request.expires_at == null || request.expires_at > now) && !friends.has(request.from.key)
      ? readTicket(request.extra[MUTUALS_TICKET_KEY]) : undefined;
    return ticket ? [{ id: request.id, from: request.from.key, receivedAt: request.received_at, ticket }] : [];
  }), now);
}

/**
 * asks `friend` (or every online friend) about each pending request it was not asked about yet,
 * in 16-item queries padded with dummies, once per request; never the requester and never relayed.
 */
export async function askMutuals(ctx: CoreContext, only?: PeerKey): Promise<void> {
  if (ctx.reachability === "nobody" || ctx.retired) return;
  const entry = state(ctx);
  const snapshot = await ctx.read();
  const now = ctx.clock.now();
  const pending = pendingLookups(snapshot, now);
  const live = new Set(pending.map(({ id }) => id));
  for (const id of entry.asked.keys()) if (!live.has(id)) entry.asked.delete(id);
  if (!pending.length) return;
  const online = ctx.presence.online();
  const friends = snapshot.edges.filter(edge => edge.deleted_at == null && edge.status === "accepted" &&
    edge.peer_key !== null && (only === undefined ? online.has(edge.peer_key) : edge.peer_key === only))
    .map(edge => edge.peer_key!);
  for (const friend of friends) {
    if (entry.asking.has(friend)) continue;
    const due = pending.filter(({ id, from }) => from !== friend && !entry.asked.get(id)?.friends.has(friend));
    if (!due.length) continue;
    entry.asking.add(friend);
    ctx.track(ask(ctx, friend, due).finally(() => entry.asking.delete(friend)));
  }
}

async function ask(ctx: CoreContext, friend: PeerKey, due: readonly MutualsPending[]): Promise<void> {
  const entry = state(ctx);
  const now = ctx.clock.now();
  for (const batch of batches(due, () => dummyTicket(random(DUMMY_TICKET_BYTES), now), () => shuffled(MUTUALS_BATCH))) {
    const budget = spend(entry.sent.get(friend), now);
    // past the friend's hourly budget the rest waits for a later connect.
    if (!budget.allowed) return;
    const opened = await dialIdentity(ctx, friend);
    if (!opened) return;
    const { device, stream } = opened;
    entry.sent.set(friend, budget.window);
    for (const id of batch.requests) {
      if (id === undefined) continue;
      const request = due.find(each => each.id === id)!;
      const held = entry.asked.get(id) ?? { from: request.from, friends: new Set<PeerKey>(), yes: new Set<PeerKey>() };
      held.friends.add(friend);
      entry.asked.set(id, held);
    }
    const reply = await exchange(ctx, device, stream, {
      type: MUTUALS_QUERY, v: 1, requestId: ctx.ids.next("mutuals"), items: batch.items,
    });
    if (!reply || liveEdge(await ctx.readSender(friend), friend)?.status !== "accepted") continue;
    let changed = false;
    reply.known.forEach((yes, index) => {
      const id = batch.requests[index];
      if (yes && id !== undefined) {
        entry.asked.get(id)?.yes.add(friend);
        changed = true;
      }
    });
    if (changed) ctx.options.onChange?.();
  }
}

async function exchange(ctx: CoreContext, device: PeerKey, stream: Stream, query: MutualsQuery): Promise<MutualsReply | undefined> {
  const cancel = ctx.clock.schedule(UnixMillisSchema.parse(ctx.clock.now() + REPLY_TIMEOUT_MS), () => stream.close());
  const frames = stream.frames()[Symbol.asyncIterator]();
  try {
    await stream.send(encodeMessageWithRegistry({ kind: "core", message: query }, kinds));
    const next = await frames.next();
    if (next.done || next.value.byteLength > 1024 || !ctx.inboundBudget.allow(device)) return;
    const decoded = decodeWithRegistry(JSON.parse(decoder.decode(next.value)), kinds);
    const reply = decoded.kind === "message" && decoded.message.kind === "core" ? decoded.message.message : undefined;
    return reply?.type === MUTUALS_REPLY && reply.requestId === query.requestId ? reply : undefined;
  } catch {
    log.debug("exchange-failed", "mutuals query got no usable reply");
  } finally {
    cancel();
    stream.close();
    await frames.return?.();
  }
}

/** answers a first-frame query from `asker`'s live device; a query from anyone else is dropped. */
export async function answerMutuals(
  ctx: CoreContext, device: PeerKey, asker: PeerKey | undefined, frame: Uint8Array, stream: Stream,
): Promise<boolean> {
  if (asker === undefined || asker === ctx.key || frame.byteLength > MAX_QUERY_BYTES || ctx.versions.refusal(asker)) return false;
  const snapshot = await ctx.read([asker]);
  if (liveEdge(snapshot, asker)?.status !== "accepted") return false;
  let query: MutualsQuery;
  try {
    const decoded = decodeWithRegistry(JSON.parse(decoder.decode(frame)), kinds);
    if (decoded.kind !== "message" || decoded.message.kind !== "core" || decoded.message.message.type !== MUTUALS_QUERY) {
      return decoded.kind === "unsupported";
    }
    query = decoded.message.message;
  } catch {
    return false;
  }
  const entry = state(ctx);
  const now = ctx.clock.now();
  const budget = spend(entry.answered.get(asker), now);
  entry.answered.set(asker, budget.window);
  let known: boolean[] = new Array<boolean>(MUTUALS_BATCH).fill(false);
  if (budget.allowed) {
    known = await answerItems({ asker, items: query.items, candidates: await candidates(ctx, snapshot, asker), now, verify: verifySignature });
  }
  await stream.send(encodeMessageWithRegistry({ kind: "core", message: {
    type: MUTUALS_REPLY, v: 1, requestId: query.requestId, known,
  } }, kinds));
  return true;
}

async function candidates(ctx: CoreContext, snapshot: SocialSnapshot, asker: PeerKey): Promise<MutualsCandidate[]> {
  const tx = await ctx.store.begin();
  let rows;
  try {
    rows = await tx.listOpaque(FRIEND_EXT_KIND, DEFAULT_RECORD_LIMITS);
  } finally {
    await tx.rollback();
  }
  const keys = new Map<string, unknown>(rows.flatMap(({ id, deletedAt, value }) => deletedAt === null ? [[id, value] as const] : []));
  const out: MutualsCandidate[] = [];
  for (const edge of snapshot.edges) {
    const identity = edge.peer_key;
    if (edge.deleted_at != null || edge.status !== "accepted" || identity === null || identity === asker) continue;
    const key = friendMutualsKey(keys.get(identity));
    if (key) out.push({ identity, key, devices: await targets(ctx, identity) });
  }
  return out;
}

function shuffled(length: number): number[] {
  const order = Array.from({ length }, (_, index) => index);
  const bytes = random(length * 4);
  const view = new DataView(bytes.buffer);
  for (let index = length - 1; index > 0; index--) {
    const pick = view.getUint32(index * 4) % (index + 1);
    [order[index], order[pick]] = [order[pick], order[index]];
  }
  return order;
}
