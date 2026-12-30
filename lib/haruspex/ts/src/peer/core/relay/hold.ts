// the relay's side: holding a put under its kind's registry row, and answering get, list, retract,
// purge, forget and info. a friend statement is verified before it is stored and its author and
// deadline come from the signed statement. a write-key kind (backup slots) is held under a signed
// proof and the storing identity's hub class.

import { base64url, fromBase64url } from "../../../identity/foundation/base64url.js";
import { parsePeerKey, verifySignature, type PeerKey } from "../../../identity/index.js";
import { isDiscoverableApp } from "../../../inbox/app-display.js";
import { classPolicy, hubPolicy, relayClass, rowPolicy, type RelayClassRule } from "../../../relay/hub.js";
import {
  forgetProofBytes, parseRelayTarget, putProofBytes, relayHeaderAad, relayItemId, retractProofBytes,
} from "../../../relay/id.js";
import {
  MAX_RELAY_BATCH, MAX_RELAY_LIST, RELAY_ITEMS_VERSION,
  type RelayAck, type RelayForget, type RelayGet, type RelayInfo, type RelayItems, type RelayLimits,
  type RelayList, type RelayListing, type RelayPurge, type RelayPut, type RelayRemoved, type RelayRetract,
} from "../../../relay/messages.js";
import { slotRetryAfterMs } from "../../../relay/policy.js";
import type {
  RelayItem, RelayLocator, RelayPolicy, RelaySlotBinding, RelayStore, RelayTarget, RelayVerifiedProof,
} from "../../../relay/ports.js";
import { RELAY_KINDS, relayKind } from "../../../seal/kinds.js";
import { liveEdge } from "../../../social/friend/edge.js";
import type { UnixMillis } from "../../../social/core/primitives.js";
import type { CoreContext } from "../context.js";
import { FRIEND_OUTCOME_KIND, FRIEND_REQUEST_KIND, readFriendPayload } from "./payload.js";

export type RelayRequest = RelayGet | RelayList | RelayRetract | RelayPurge | RelayForget | RelayInfo;
export type RelayAnswer = RelayItems | RelayListing | RelayRemoved | RelayLimits;

const REQUESTS = new Set([
  "haruspex:relay-get", "haruspex:relay-list", "haruspex:relay-retract", "haruspex:relay-purge", "haruspex:relay-forget",
  "haruspex:relay-info",
]);
export const isRelayRequest = (message: { readonly type: string }): message is RelayRequest => REQUESTS.has(message.type);

const friendKind = (kind: string) => kind === FRIEND_REQUEST_KIND || kind === FRIEND_OUTCOME_KIND;
const isLocator = (target: RelayTarget) => target.startsWith("locator:");

/** the most a `relay-limits` number may carry. */
const MAX_SAFE = Number.MAX_SAFE_INTEGER;

type Proof = NonNullable<RelayPut["proof"]>;
type Config = NonNullable<CoreContext["options"]["relay"]>;
type Reason = NonNullable<RelayAck["reason"]>;

/**
 * the class a write-key kind is held under for `from`: the hook's name, else `friend` on a friend
 * relay; `{ class: undefined }` on a hub that cannot name anyone's class (the row's caps alone).
 * assumption (CHAT): a class the hook names but the table lacks, or a hub hook that knows no class
 * for `from` (`unknown`), holds nothing, refused `quota_bytes`.
 */
export function storingClass(
  config: Config, from: PeerKey,
): { readonly class: { readonly name: string; readonly rule: RelayClassRule } | undefined } | { readonly refused: Reason } {
  const policy = hubPolicy(config.hub);
  const classify = config.hub?.classify;
  const name = classify?.(from) ?? (policy.mode === "friend" ? "friend" : undefined);
  if (name === undefined) return classify !== undefined ? { refused: "quota_bytes" } : { class: undefined };
  const rule = relayClass(policy, name);
  return rule === undefined ? { refused: "quota_bytes" } : { class: { name, rule } };
}

/**
 * checks a write-key put's signature against the bound key, or the one it names at the first
 * put. the store then applies the binding, `seq` and floor rules.
 */
async function verifyPut(
  ctx: CoreContext, store: RelayStore, header: Uint8Array, payload: Uint8Array, locator: RelayLocator,
  kind: string, proof: Proof,
): Promise<{ readonly proof: RelayVerifiedProof; readonly bound?: RelaySlotBinding } | { readonly refused: Reason }> {
  let writePub: PeerKey | undefined;
  if (proof.write_pub !== undefined) {
    const parsed = parsePeerKey(proof.write_pub);
    if (!parsed.ok) return { refused: "bad_proof" };
    writePub = parsed.peer_key;
  }
  const bound = await store.slot(kind, locator);
  const key = bound?.writePub ?? writePub;
  if (key === undefined) return { refused: "bad_proof" };
  const signed = putProofBytes({ relay: ctx.key, headerAad: header, payload, seq: proof.seq, writePub: proof.write_pub });
  if (!verifySignature(key, signed, proof.sig)) return { refused: "bad_proof" };
  return { proof: { seq: proof.seq, ...(writePub !== undefined && { writePub }) }, ...(bound !== undefined && { bound }) };
}

/**
 * a retract by slot: atomically consumes the signed sequence and removes the held item.
 */
async function retractSlot(ctx: CoreContext, store: RelayStore, message: RelayRetract): Promise<number> {
  const { kind, slot, target: text, proof } = message;
  if (kind === undefined || slot === undefined || text === undefined || proof === undefined) return 0;
  const target = parseRelayTarget(text);
  if (target === undefined || !isLocator(target)) return 0;
  const bound = await store.slot(kind, target as RelayLocator);
  if (bound === undefined || proof.seq <= bound.seq) return 0;
  if (!verifySignature(bound.writePub, retractProofBytes({ relay: ctx.key, locator: text, seq: proof.seq }), proof.sig)) return 0;
  return store.retractSlot(kind, target as RelayLocator, slot, bound.writePub, proof.seq, ctx.clock.now());
}

/** the kinds a relay-forget drops and refuses; identity-addressed items stay (the first device's key is the identity's too). */
const DEVICE_KINDS = RELAY_KINDS.filter((row) => row.target === "device").map((row) => row.kind);

/** drops and refuses the device-addressed kinds held for the device when it signed the forget. */
async function forget(ctx: CoreContext, store: RelayStore, { device, sig }: RelayForget): Promise<number> {
  const parsed = parsePeerKey(device);
  if (!parsed.ok || !verifySignature(parsed.peer_key, forgetProofBytes({ relay: ctx.key, device }), sig)) return 0;
  return store.forget(parsed.peer_key, DEVICE_KINDS);
}

async function liveFriend(ctx: CoreContext, peer: PeerKey): Promise<boolean> {
  const status = liveEdge(await ctx.read([peer]), peer)?.status;
  return status === "accepted" || status === "allowed";
}

/**
 * holds a put in the contract's refusal order: kind, suite, target form, size, ttl, the handing
 * peer, then the per-kind and store caps. undefined: drop the stream (a forged friend statement).
 */
export async function hold(ctx: CoreContext, from: PeerKey, put: RelayPut): Promise<RelayAck | undefined> {
  const config = ctx.options.relay;
  if (config === undefined) return undefined;
  const payload = fromBase64url(put.payload) ?? new Uint8Array();
  const id = relayItemId(put.kind, payload);
  const ack = (result: RelayAck["result"], extra: Partial<RelayAck> = {}): RelayAck =>
    ({ type: "haruspex:relay-ack", v: put.v, id, result, ...extra });
  const refuse = (reason: NonNullable<RelayAck["reason"]>) => ack("refused", { reason });
  const row = relayKind(put.kind);
  if (row === undefined) return refuse("kind_not_allowed");
  const suite = put.suite ?? "none";
  if (!row.suites.includes(suite)) return refuse("suite_not_allowed");
  const target = parseRelayTarget(put.target);
  if (target === undefined) return refuse("invalid");
  if (isLocator(target) !== (row.target === "locator")) return refuse("target_not_allowed");
  if (row.target === "device" && await config.store.forgotten(target as PeerKey)) return refuse("target_not_allowed");
  if (payload.length > row.caps.maxPayloadBytes) return refuse("too_large");

  const now = ctx.clock.now();
  const friend = friendKind(put.kind);
  let author = from;
  let expiresAt = now + Math.min(put.ttl_ms ?? row.caps.defaultTtlMs ?? row.caps.maxTtlMs, row.caps.maxTtlMs);
  if (friend && !isLocator(target)) {
    const item = readFriendPayload(put.kind, payload, from, target as PeerKey);
    if (item === undefined || await ctx.verifyOrigin(item.signature, item.binding, item.authority) === null) {
      ctx.emergent("friend_proof_invalid", "a held friend statement with invalid proof was dropped", from, id);
      return undefined;
    }
    author = item.binding.event.from;
    const deadline = item.binding.kind === "incoming_friend_request"
      ? item.binding.event.expires_at
      : item.binding.event.request_deadline;
    expiresAt = deadline ?? Number.MAX_SAFE_INTEGER;
  }
  const writeKey = row.handOver === "write_key_on_hub";
  const hub = hubPolicy(config.hub);
  // a hub holds a write-key kind for anyone; every other kind is held for live friends.
  if ((!writeKey || hub.mode === "friend") && !await liveFriend(ctx, from)) return refuse("not_a_friend");
  let policy = ctx.relayPolicy;
  if (writeKey) {
    const named = storingClass(config, from);
    if ("refused" in named) return refuse(named.refused);
    policy = classPolicy(hub, ctx.relayPolicy, row, named.class?.rule);
  } else if (!friend) {
    policy = rowPolicy(ctx.relayPolicy, row);
  }
  let verified: { readonly proof: RelayVerifiedProof; readonly bound?: RelaySlotBinding } | undefined;
  if (writeKey) {
    await config.store.expire(now);
    if (put.proof === undefined) return refuse("bad_proof");
    // assumption (CHAT): a write-key put names its slot; one without is `invalid`.
    if (put.slot === undefined || !isLocator(target)) return refuse("invalid");
    const header = relayHeaderAad({ suite, kind: put.kind, target: put.target, slot: put.slot });
    const checked = await verifyPut(ctx, config.store, header, payload, target as RelayLocator, put.kind, put.proof);
    if ("refused" in checked) return refuse(checked.refused);
    verified = checked;
  }
  if (!friend) {
    const held = await config.store.forTarget(target, Number.MAX_SAFE_INTEGER);
    if (!held.some((other) => other.id === id)) {
      const same = held.filter((other) => other.kind === put.kind &&
        !(put.slot !== undefined && other.slot === put.slot && (verified !== undefined || other.handedBy === from)));
      if (same.length >= row.caps.maxItemsPerTarget) return refuse("too_many_for_target");
      const bytes = same.reduce((sum, other) => sum + other.payload.length, payload.length);
      if (row.caps.maxBytesPerTarget !== undefined && bytes > row.caps.maxBytesPerTarget) return refuse("quota_bytes");
    }
  }
  const item: RelayItem = {
    id,
    kind: put.kind,
    target,
    from: author,
    payload,
    expiresAt: expiresAt as UnixMillis,
    handedBy: from,
    receivedAt: now,
    suite,
    ...(put.slot !== undefined && { slot: put.slot }),
  };
  const result = verified !== undefined
    ? await config.store.bindAndPut(item, verified.proof, policy)
    : await config.store.put(item, policy);
  if (ctx.trace.active && result.kind === "stored" && !isLocator(target)) {
    ctx.trace.emit({ kind: "held", item: id, target: target as PeerKey, from });
  }
  if (result.kind === "refused") {
    if (result.reason === "rate_limited" && verified?.bound !== undefined && put.v >= 2) {
      return ack("refused", { reason: "rate_limited", retry_after_ms: slotRetryAfterMs(verified.bound, policy.slotFloorMs ?? 0, now) });
    }
    return refuse(result.reason);
  }
  const granted = Math.max(0, Math.min(expiresAt, now + policy.maxTtlMs) - now);
  return ack(result.kind, result.kind === "stored" && put.v >= 2 ? { granted_ttl_ms: granted } : {});
}

const remaining = (item: RelayItem, now: number) => Math.max(0, item.expiresAt - now);

/**
 * answers get, list, retract, purge and info. the asker is the target of what it reads or purges:
 * its identity or the device it speaks from. undefined: this peer holds nothing for anyone.
 */
export async function serve(
  ctx: CoreContext, from: PeerKey, device: PeerKey, message: RelayRequest,
): Promise<RelayAnswer | undefined> {
  const config = ctx.options.relay;
  if (config === undefined) return undefined;
  const { store } = config;
  const now = ctx.clock.now();
  await store.expire(now);
  const mine: RelayTarget[] = device === from ? [from] : [from, device];
  switch (message.type) {
    case "haruspex:relay-get": {
      const items: RelayItem[] = [];
      if (message.by === "id") {
        for (const target of mine) items.push(...await store.get(target, message.ids));
      } else {
        const target = parseRelayTarget(message.target);
        if (target !== undefined && isLocator(target)) {
          items.push(...(await store.forTarget(target, MAX_RELAY_BATCH)).filter((item) => item.kind === message.kind));
        }
      }
      return {
        type: "haruspex:relay-items",
        v: 2,
        items: items.map((item) => ({
          id: item.id, kind: item.kind, payload: base64url(item.payload), suite: item.suite,
          ...(item.slot !== undefined && { slot: item.slot }), remaining_ttl_ms: remaining(item, now),
        })),
      };
    }
    case "haruspex:relay-list": {
      const limit = Math.min(message.limit ?? MAX_RELAY_LIST, MAX_RELAY_LIST);
      // a cursor names an item of one of the asker's targets; the page resumes there.
      let start = 0;
      let after: string | undefined;
      if (message.after !== undefined) {
        for (const [index, target] of mine.entries()) {
          if ((await store.get(target, [message.after])).length > 0) {
            start = index;
            after = message.after;
            break;
          }
        }
      }
      const held: RelayItem[] = [];
      for (const [index, target] of mine.entries()) {
        if (index < start) continue;
        held.push(...await store.list(target, index === start ? after : undefined, limit + 1 - held.length));
        if (held.length > limit) break;
      }
      const next = held.length > limit ? held[limit - 1].id : undefined;
      return {
        type: "haruspex:relay-listing",
        v: 2,
        entries: held.slice(0, limit).map((item) => ({
          id: item.id, kind: item.kind, suite: item.suite, ...(item.slot !== undefined && { slot: item.slot }),
          size: item.payload.length, remaining_ttl_ms: remaining(item, now),
        })),
        ...(next !== undefined && { next }),
      };
    }
    case "haruspex:relay-retract":
      return {
        type: "haruspex:relay-removed",
        v: 2,
        removed: message.ids ? await store.retract(from, message.ids) : await retractSlot(ctx, store, message),
      };
    case "haruspex:relay-purge": {
      let handedBy: PeerKey | undefined;
      if (message.scope !== "mine") {
        const parsed = parsePeerKey(message.scope.handed_by);
        if (!parsed.ok) return { type: "haruspex:relay-removed", v: 2, removed: 0 };
        handedBy = parsed.peer_key;
      }
      let removed = 0;
      for (const target of mine) removed += await store.purge({ target, ...(handedBy !== undefined && { handedBy }) });
      return { type: "haruspex:relay-removed", v: 2, removed };
    }
    case "haruspex:relay-forget":
      return { type: "haruspex:relay-removed", v: 2, removed: await forget(ctx, store, message) };
    case "haruspex:relay-info": {
      const friend = await liveFriend(ctx, from);
      const hub = hubPolicy(config.hub);
      const onHub = hub.mode === "hub";
      const named = storingClass(config, from);
      const registered = await ctx.inbox.listApps();
      const apps = registered.ok ? (config.hostedApps ?? []).filter(id =>
        !registered.value.some(app => app.app === id && !isDiscoverableApp(app))) : [];
      return {
        type: "haruspex:relay-limits",
        v: 2,
        class: "hub",
        relay_version: RELAY_ITEMS_VERSION,
        apps,
        kinds: Object.fromEntries(RELAY_KINDS.map((row) => {
          let allowed = friend;
          let policy: RelayPolicy;
          if (friendKind(row.kind)) {
            policy = ctx.relayPolicy;
          } else if (row.handOver === "write_key_on_hub") {
            const classed = "refused" in named ? undefined : classPolicy(hub, ctx.relayPolicy, row, named.class?.rule);
            allowed = classed !== undefined && (onHub || friend);
            policy = classed ?? rowPolicy(ctx.relayPolicy, row);
          } else {
            policy = rowPolicy(ctx.relayPolicy, row);
          }
          return [row.kind, {
            allowed,
            suites: [...row.suites],
            max_payload_bytes: Math.min(policy.maxPayloadBytes, row.caps.maxPayloadBytes, MAX_SAFE),
            max_ttl_ms: Math.min(policy.maxTtlMs, row.caps.maxTtlMs, MAX_SAFE),
            slots: row.delivery !== "queue",
          }];
        })),
        // assumption (CHAT): the asker hears its class only when the hook named it; a friend
        // relay's default `friend` is no news about the asker.
        ...(config.hub?.classify !== undefined && !("refused" in named) && named.class !== undefined &&
          { asker_class: named.class.name }),
      };
    }
  }
}
