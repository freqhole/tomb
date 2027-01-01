// the relay's side: holding a put under its kind's registry row, and answering get, list, retract,
// purge, forget and info. a friend statement is verified before it is stored and its author and
// deadline come from the signed statement. a write-key kind (backup slots) is held under a signed
// proof and the storing identity's live role on at least one hosted app. a linked device with no
// role of its own is held under its person's role and caps, through this hub's held signed device
// history.

import { base64url, fromBase64url } from "../../../identity/foundation/base64url.js";
import { parsePeerKey, verifySignature, type PeerKey } from "../../../identity/index.js";
import { isDiscoverableApp } from "../../../inbox/app-display.js";
import { classPolicy, hubPolicy, relayClass, rowPolicy, type RelayHubPolicy } from "../../../relay/hub.js";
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
import { decodeOffer } from "../../../relay/admission/offer.js";
import {
  ADMISSION_KIND, checkHeld, offerSelection, sealedDeadline, verifyBinding,
} from "../../../relay/admission/seal.js";
import { FREQHOLE_ROLE_HIERARCHY, hasAtLeastRole, type FreqholeRole } from "../../../permissions/index.js";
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
const DAY_MS = 24 * 60 * 60 * 1000;
/** how long a friend statement is held when its target has a role on this hub. */
export const FRIEND_HOLD_MEMBER_MS = 30 * DAY_MS;
/** how long a friend statement is held when its target has no role on this hub. */
export const FRIEND_HOLD_STRANGER_MS = 7 * DAY_MS;
const isLocator = (target: RelayTarget) => target.startsWith("locator:");

/** the most a `relay-limits` number may carry. */
const MAX_SAFE = Number.MAX_SAFE_INTEGER;

type Proof = NonNullable<RelayPut["proof"]>;
type Config = NonNullable<CoreContext["options"]["relay"]>;
type Reason = NonNullable<RelayAck["reason"]>;

/** the hub class row a live app role is held under, as rust `role_limits`. */
const roleRule = (hub: RelayHubPolicy, role: FreqholeRole) =>
  relayClass(hub, role === "root" ? "admin" : role === "viewer" ? "visitor" : role);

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

/**
 * the authority's live role on a hosted app, from this hub's host ACL: `app_not_allowed` when the
 * host does not own the app here, `policy_off` when the app's hold setting is `nobody`,
 * `not_a_member` below viewer. the twin of rust `app_role`.
 */
async function appRole(
  ctx: CoreContext, app: string, person: PeerKey,
): Promise<{ readonly role: FreqholeRole } | { readonly refused: Reason }> {
  const authority = ctx.options.adminAuthority;
  if (authority === undefined) return { refused: "app_not_allowed" };
  const found = await authority.withResource({ kind: "app", id: app }, async (session):
    Promise<{ readonly role: FreqholeRole | null } | { readonly refused: Reason } | undefined> =>
    session.identity !== ctx.key ? undefined
      : await session.relayHoldFor?.() === "nobody" ? { refused: "policy_off" }
      : { role: await session.roleOf(person) });
  if (found === undefined) return { refused: "app_not_allowed" };
  if ("refused" in found) return found;
  const { role } = found;
  return role !== null && role !== "blocked" && hasAtLeastRole(FREQHOLE_ROLE_HIERARCHY, role, "viewer")
    ? { role } : { refused: "not_a_member" };
}

/**
 * the highest live role `person` has across the hosted apps that still hold, for puts that name
 * no app (backups) and the info reply. the twin of rust `best_role`.
 */
export async function bestRole(ctx: CoreContext, config: Config, person: PeerKey): Promise<FreqholeRole | undefined> {
  let best: FreqholeRole | undefined;
  for (const app of config.hostedApps ?? []) {
    const found = await appRole(ctx, app, person);
    if ("role" in found && (best === undefined || hasAtLeastRole(FREQHOLE_ROLE_HIERARCHY, found.role, best))) {
      best = found.role;
    }
  }
  return best;
}

/**
 * the role a put is held under and the person it is charged to. the handing key's own role comes
 * first; a key with none that this hub's held signed device history shows as an active device of
 * another person is held under that person's live role and caps, the same check a pull
 * makes. a removed, suspended or unplaceable device stays `not_a_member`. the twin of
 * rust `put_role`.
 */
async function putRole(
  ctx: CoreContext, config: Config, from: PeerKey, app: string | undefined,
): Promise<{ readonly role: FreqholeRole; readonly person: PeerKey } | { readonly refused: Reason }> {
  const roleFor = async (person: PeerKey) => {
    if (app !== undefined) return await appRole(ctx, app, person);
    const role = await bestRole(ctx, config, person);
    return role === undefined ? { refused: "not_a_member" as const } : { role };
  };
  const own = await roleFor(from);
  if ("role" in own) return { role: own.role, person: from };
  const directory = ctx.devices;
  if (own.refused !== "not_a_member" || directory === undefined || !(config.hostedApps ?? []).length) return own;
  if ((await directory.resolve(from)).kind !== "unknown") return own;
  const device = await directory.resolve(from, true);
  if (device.kind !== "friend" || device.identity === from) return own;
  const found = await roleFor(device.identity);
  return "role" in found ? { role: found.role, person: device.identity } : found;
}

/**
 * checks a sealed admission copy before holding it: authority-signed evidence that delegates
 * this hub, a copy sealed under it, and the authority's live role on the delegated app. the
 * copy's target is the authority's identity key, which alone may pull it. ok: the app the copy
 * is for and its expiry (the sealed deadline, within the kind's longest lifetime).
 */
async function checkAdmission(
  ctx: CoreContext, config: Config, put: RelayPut, target: RelayTarget, payload: Uint8Array, maxTtlMs: number,
): Promise<{ readonly app: string; readonly expiresAt: number } | { readonly refused: Reason }> {
  if (put.admission === undefined || isLocator(target)) return { refused: "bad_proof" };
  if (put.app === undefined) return { refused: "app_not_allowed" };
  const authority = target as PeerKey;
  const now = ctx.clock.now();
  const offer = await decodeOffer(put.admission, { endpoint: authority, app: put.app }, now);
  if (!offer.ok) return { refused: "bad_proof" };
  const { relay } = offer.value.delegation;
  if (relay.key !== ctx.key || !(config.hostedApps ?? []).includes(relay.app)) return { refused: "app_not_allowed" };
  const selection = offerSelection(offer.value);
  const binding = selection && await verifyBinding(selection, offer.value, now);
  const deadline = binding?.ok && checkHeld(binding.value, payload, now).ok ? sealedDeadline(payload) : undefined;
  if (deadline === undefined) return { refused: "bad_proof" };
  const role = await appRole(ctx, relay.app, authority);
  if ("refused" in role) return role;
  return { app: put.app, expiresAt: Math.min(deadline, now + maxTtlMs) };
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
  if (put.kind === ADMISSION_KIND) {
    // the applicant need not be this hub's friend: the authority's delegation is the permission.
    const checked = await checkAdmission(ctx, config, put, target, payload, row.caps.maxTtlMs);
    if ("refused" in checked) return refuse(checked.refused);
    const policy = rowPolicy(ctx.relayPolicy, row);
    const item: RelayItem = {
      id, kind: put.kind, target, from, payload, expiresAt: checked.expiresAt as UnixMillis, handedBy: from,
      receivedAt: now, suite,
    };
    // the hub cannot read the sealed request, so the per-applicant count is the depositing device's.
    const result = await config.store.putAdmission(item, policy, checked.app, from);
    if (result.kind === "refused") return refuse(result.reason);
    const granted = Math.max(0, Math.min(checked.expiresAt, now + policy.maxTtlMs) - now);
    return ack(result.kind, result.kind === "stored" && put.v >= 2 ? { granted_ttl_ms: granted } : {});
  }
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
  let member: Promise<boolean> | undefined;
  const targetMember = () => member ??= friend && !isLocator(target)
    ? bestRole(ctx, config, target as PeerKey).then(found => found !== undefined)
    : Promise.resolve(false);
  // a write-key kind (backup slots) that names no app is held for someone with a live role on at
  // least one hosted app that still holds, under that best role's caps and the hub's floor. every
  // other put needs a named hosted app and the sender's live role on it. either way a linked
  // device is held under its person's role and charged to the person.
  let role: FreqholeRole | undefined;
  let charged = from;
  if (writeKey && put.app === undefined) {
    const found = await putRole(ctx, config, from, undefined);
    if ("refused" in found) return refuse(found.refused);
    ({ role, person: charged } = found);
  } else if (put.app === undefined && put.kind === FRIEND_OUTCOME_KIND && await targetMember()) {
    // an answer handed back to the hub that delivered its request names no app: it is held for
    // a requester with a role here.
  } else {
    if (put.app === undefined || !(config.hostedApps ?? []).includes(put.app)) return refuse("app_not_allowed");
    const found = await putRole(ctx, config, from, put.app);
    // the accept or decline goes back the way the request came: it is held for a requester
    // with a role here even when the answering device has none.
    if ("refused" in found) {
      if (!(found.refused === "not_a_member" && put.kind === FRIEND_OUTCOME_KIND &&
        await targetMember())) return refuse(found.refused);
    } else {
      ({ role, person: charged } = found);
    }
  }
  let policy = ctx.relayPolicy;
  if (writeKey) {
    if (role === undefined) return refuse("not_a_member");
    policy = classPolicy(hub, ctx.relayPolicy, row, roleRule(hub, role));
  } else if (!friend) {
    policy = rowPolicy(ctx.relayPolicy, row);
  } else {
    // a friend statement is held 30 days for a target with a role on this hub and 7 days for
    // anyone else.
    const cap = await targetMember() ? FRIEND_HOLD_MEMBER_MS : FRIEND_HOLD_STRANGER_MS;
    policy = { ...policy, maxTtlMs: Math.min(policy.maxTtlMs, cap) };
  }
  let verified: { readonly proof: RelayVerifiedProof; readonly bound?: RelaySlotBinding } | undefined;
  if (writeKey) {
    await config.store.expire(now);
    if (put.proof === undefined) return refuse("bad_proof");
    // assumption: a write-key put names its slot; one without is `invalid`.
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
  // a linked device's put is held as its person's: the person is the author of a non-friend
  // item and its caps count against the person, while `handedBy` stays the device, so a retract,
  // a purge and the hub push check still see who handed it over.
  const item: RelayItem = {
    id,
    kind: put.kind,
    target,
    from: friend ? author : charged,
    payload,
    expiresAt: expiresAt as UnixMillis,
    handedBy: from,
    receivedAt: now,
    suite,
    ...(put.slot !== undefined && { slot: put.slot }),
    ...(charged !== from && { chargedTo: charged }),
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
    // the stored sequence lets the writer retry above it; a bound slot holding nothing
    // was taken down, which a retry must not undo.
    if (result.reason === "slot_conflict" && verified?.bound !== undefined && put.v >= 2) {
      const held = await config.store.forTarget(target, Number.MAX_SAFE_INTEGER);
      const takenDown = !held.some((other) => other.kind === put.kind && other.slot === put.slot);
      return ack("refused", { reason: "slot_conflict", stored_seq: verified.bound.seq, taken_down: takenDown });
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
  if (ctx.trace.active && store.expireIds !== undefined) {
    for (const item of await store.expireIds(now)) ctx.trace.emit({ kind: "expired", item });
  } else {
    await store.expire(now);
  }
  const mine: RelayTarget[] = device === from ? [from] : [from, device];
  switch (message.type) {
    case "haruspex:relay-get": {
      const items: RelayItem[] = [];
      if (message.by === "id") {
        for (const target of mine) {
          items.push(...(await store.get(target, message.ids)).filter((item) => item.kind !== ADMISSION_KIND));
        }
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
        // sealed admission copies leave only through the dedicated admission pull.
        const page = (await store.list(target, index === start ? after : undefined, Number.MAX_SAFE_INTEGER))
          .filter((item) => item.kind !== ADMISSION_KIND);
        held.push(...page.slice(0, limit + 1 - held.length));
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
      const hub = hubPolicy(config.hub);
      const best = await bestRole(ctx, config, from);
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
          let allowed = best !== undefined;
          let policy: RelayPolicy;
          if (friendKind(row.kind)) {
            policy = ctx.relayPolicy;
          } else if (row.handOver === "write_key_on_hub") {
            policy = classPolicy(hub, ctx.relayPolicy, row, best === undefined ? undefined : roleRule(hub, best));
          } else if (row.handOver === "applicant") {
            // any applicant may deposit a copy under an authority's delegation of this hub.
            allowed = (config.hostedApps ?? []).length > 0;
            policy = rowPolicy(ctx.relayPolicy, row);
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
        // the asker hears its best live role across the hosted apps, as rust.
        ...(best !== undefined && { asker_class: best }),
      };
    }
  }
}
