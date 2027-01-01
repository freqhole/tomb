// a peer's relay loops: handing undelivered friend statements to relays, pushing held items and
// the outcome outbox to a peer that proved reachable, and announcing itself on start, on coming back
// online and after a long gap so relays push what waits for it. every exchange is one negotiated session.

import { base64url, fromBase64url } from "../../../identity/foundation/base64url.js";
import { replayAuthority } from "../../../devices/authority.js";
import type { DeviceOp } from "../../../devices/ops.js";
import type { PeerKey } from "../../../identity/index.js";
import { parseRelayTarget, relayItemId } from "../../../relay/id.js";
import { createMemoryRelayStore } from "../../../relay/memory.js";
import {
  MAX_RELAY_BATCH, MAX_RELAY_PAYLOAD_BYTES, RELAY_ITEMS_FEATURE, RELAY_ITEMS_VERSION,
  type RelayAck, type RelayItems, type RelayLimits, type RelayPut,
} from "../../../relay/messages.js";
import { ADMISSION_KIND } from "../../../relay/admission/seal.js";
import { retryHandOffs } from "./admission.js";
import type { RelayPolicy, RelayStore, RelayTarget } from "../../../relay/ports.js";
import { DEFAULT_RECORD_LIMITS, type RecordLimits } from "../../../record/extra.js";
import { relayKind } from "../../../seal/kinds.js";
import { RecordIdSchema, type UnixMillis } from "../../../social/core/primitives.js";
import type { SocialTransaction } from "../../../social/core/contracts.js";
import { liveEdge } from "../../../social/friend/edge.js";
import { statementBytes, type SocialOriginBinding } from "../../../social/request/origin.js";
import type { OutboxItem } from "../../outbox.js";
import type { Cancel } from "../../ports.js";
import type { CoreContext, PreparedItem, Relay, RelayExchange } from "../context.js";
import { targets } from "../devices/dial.js";
import { receiveRelayItems } from "../inbound.js";
import type { FriendProof } from "../proof.js";
import { FRIEND_OUTCOME_KIND, FRIEND_REQUEST_KIND, friendKind, friendPayload } from "./payload.js";
import { extVersions } from "../profile/rules.js";
import { appRelaysInUse, friendRelayHubs } from "../profile/relay-hubs.js";
import { FREQHOLE_ROLE_HIERARCHY, hasAtLeastRole } from "../../../permissions/index.js";
import { openSession } from "./session.js";
import { createHubDelivery } from "./deliver.js";

/** at most three distinct app relays are tried for one item. */
const MAX_RELAYS = 3;
const WATCH_MS = 60_000;
/** a watch tick this late means the clock jumped or the device slept: announce again. */
const LONG_GAP_MS = 10 * 60_000;
export const RELAY_OUTBOX = "relay-item";
const PREPARED = "relay_prepared";
/** a prepared payload is up to 1 MiB, so its record is larger than the default. */
const PREPARED_LIMITS: RecordLimits = { maxBytes: 2 * 1024 * 1024, maxDepth: 8 };

async function finishAll(work: readonly Promise<unknown>[]): Promise<void> {
  const failed = (await Promise.allSettled(work)).find(result => result.status === "rejected");
  if (failed) throw failed.reason;
}

/** the put for a relay that agreed on `version`, or undefined when version 1 cannot carry it. */
export function preparedPut(item: PreparedItem, version: number): RelayPut | undefined {
  const row = relayKind(item.kind);
  const signed = row !== undefined && row.caps.defaultTtlMs === undefined;
  if (version < 2 && (item.suite !== "none" || !signed || item.slot !== undefined || item.app !== undefined ||
      item.proof !== undefined)) return undefined;
  const base = { type: "haruspex:relay-put", kind: item.kind, target: item.target, payload: base64url(item.payload) } as const;
  if (version < 2) return { ...base, v: 1 };
  return {
    ...base, v: 2, suite: item.suite, ...(!signed && { ttl_ms: item.ttlMs }),
    ...(item.slot !== undefined && { slot: item.slot }), ...(item.app !== undefined && { app: item.app }),
    ...(item.proof !== undefined && { proof: item.proof }),
  };
}

/** the statement as a hub holds it: the name and short message only, no picture or bio. */
function hubCopy(binding: SocialOriginBinding): SocialOriginBinding {
  if (binding.kind === "incoming_friend_request") {
    const { introduction } = binding.event;
    return { ...binding, event: { ...binding.event, introduction: { ...introduction, bio: null, avatar: null, accent: null } } };
  }
  const { profile } = binding.event;
  return profile == null ? binding : { ...binding, event: { ...binding.event, profile: { ...profile, bio: null, accent: null } } };
}

/** a refusal that will not change for this kind while the relay runs: never ask it again. */
const unusable = (reason: RelayAck["reason"]) =>
  reason === "kind_not_allowed" || reason === "suite_not_allowed" || reason === "too_large" || reason === "app_not_allowed";

interface Prepared {
  readonly kind: string;
  readonly suite: string;
  readonly target: string;
  readonly slot?: string;
  readonly ttlMs: number;
  readonly app?: string;
  readonly payload: string;
  readonly proof?: RelayPut["proof"];
}

function readPrepared(value: unknown): PreparedItem | undefined {
  if (typeof value !== "object" || value === null || !("payload" in value)) return undefined;
  const stored = value as Prepared;
  const target = parseRelayTarget(stored.target);
  const payload = fromBase64url(stored.payload);
  if (target === undefined || payload === undefined) return undefined;
  return { ...stored, target, payload };
}

async function writePrepared(
  tx: SocialTransaction, id: string, value: Prepared | Record<string, never>, now: number, deleted: boolean,
): Promise<void> {
  const key = RecordIdSchema.parse(id);
  const before = await tx.loadOpaque(PREPARED, key, PREPARED_LIMITS);
  await tx.compareExchangeOpaque(PREPARED, key, before?.revision ?? null, {
    recordKind: PREPARED, id: key, revision: (before?.revision ?? -1) + 1, updatedAt: now,
    deletedAt: deleted ? now : null, version: 1, value: JSON.parse(JSON.stringify(value)),
  }, PREPARED_LIMITS);
}

// the outbox only holds this peer's own outcomes, so nothing caps it but their deadlines.
const OUTBOX_POLICY: RelayPolicy = {
  maxItems: Number.POSITIVE_INFINITY,
  maxPerPeer: Number.POSITIVE_INFINITY,
  maxPerTarget: Number.POSITIVE_INFINITY,
  maxPayloadBytes: Number.POSITIVE_INFINITY,
  maxTtlMs: Number.POSITIVE_INFINITY,
};

const INERT: Relay = {
  features: {},
  arrived: async () => undefined,
  servePull: async () => undefined,
  provesCarried: async () => false,
  serveAdmission: async () => undefined,
  refresh: async () => undefined,
  refreshAppsForRelay: async () => undefined,
  refreshAppProvider: async () => undefined,
  handOff: async () => false,
  handOffItem: async () => [],
  enqueue: async () => ({ ok: false, reason: "invalid", detail: "relay-items is off" }),
  start: () => undefined,
  close: () => undefined,
};

export function createRelay(ctx: CoreContext): Relay {
  // an applicant with no relay options of its own still hands off again the requests a relay hub missed.
  if (ctx.options.relay === undefined) return { ...INERT, refresh: () => retryHandOffs(ctx) };
  const { store, outbox = createMemoryRelayStore() } = ctx.options.relay;
  const silent = new Set<PeerKey>();
  /** (relay, kind) pairs a relay refused for good; asked again after a restart. */
  const refused = new Set<string>();
  const pushing = new Set<string>();
  const pulls = new Set<() => void>();
  let watcher: Cancel | undefined;
  let online: Cancel | undefined;
  /** the transport came back online since the last watch tick. */
  let rejoined = false;
  let closed = false;
  let refreshing: Promise<void> | undefined;
  const visible = () => !closed && ctx.reachability !== "nobody";
  const usedAppRelays = () => appRelaysInUse(ctx);
  const hubDelivery = createHubDelivery(
    ctx, store, () => hostsApps(), (identity, device) => provesTarget(identity, device), WATCH_MS,
  );

  async function adminKnowsMember(app: string, person: PeerKey): Promise<boolean> {
    const authority = ctx.options.adminAuthority;
    if (!authority) return false;
    return await authority.withResource({ kind: "app", id: app }, async session => {
      if (session.identity !== ctx.key) return false;
      const own = await session.roleOf(ctx.key);
      if (own === null || !hasAtLeastRole(FREQHOLE_ROLE_HIERARCHY, own, "admin")) return false;
      const member = await session.roleOf(person);
      return member !== null && member !== "blocked";
    }) ?? false;
  }

  /** the hubs to hand an item for `target` to. a friend statement (`ownHubs`) goes to every own hub,
   * since its target is not a friend yet and shares no known app; anything else goes only to
   * hubs of apps the target person is known to use. */
  async function candidates(
    target: RelayTarget, boundApp: string | undefined, ownHubs: boolean,
  ): Promise<{ readonly app: string; readonly key: PeerKey }[]> {
    let person = target.startsWith("locator:") || target === ctx.key ? undefined : target as PeerKey;
    if (person !== undefined) {
      const sender = await ctx.devices?.resolve(person);
      if (sender?.kind === "removed" || sender?.kind === "suspended") return [];
      if (sender?.kind === "own_sibling") person = undefined;
      else if (sender?.kind === "friend") person = sender.identity;
    }
    if (ownHubs) person = undefined;
    let shared: Readonly<Record<string, number>> = {};
    if (person !== undefined) {
      const tx = await ctx.store.begin();
      try {
        const row = await tx.loadOpaque("peer_core_friend_ext", RecordIdSchema.parse(person), DEFAULT_RECORD_LIMITS);
        if (row?.deletedAt === null) shared = extVersions(row.value);
      } finally {
        await tx.rollback();
      }
    }
    const seen = new Set<PeerKey>();
    const selected = [];
    for (const candidate of await usedAppRelays()) {
      const { app, key } = candidate;
      if (boundApp !== undefined && boundApp !== app) continue;
      if (key === target || key === ctx.key || silent.has(key) || seen.has(key)) continue;
      if (person !== undefined && shared[app] === undefined && !await adminKnowsMember(app, person)) continue;
      seen.add(key);
      selected.push(candidate);
      if (selected.length === MAX_RELAYS) break;
    }
    return selected;
  }

  /** gives `peer` what `store` holds for it, a batch at a time, until it stops taking. with
   * `admission`, only the sealed admission copies (true) or everything but them (false). */
  async function push(
    store: RelayStore, name: string, peer: PeerKey, offered?: RelayExchange, device?: PeerKey, target = peer,
    admission?: boolean, provesTarget?: () => Promise<boolean>,
  ): Promise<boolean> {
    const key = `${name}:${peer}`;
    if (!visible() || pushing.has(key)) return false;
    pushing.add(key);
    // a device-form item (a sealed copy) goes only to the key it names, so another device of the
    // person gets the person's identity-form items and its own copies, never a sibling's.
    const sibling = target !== (device ?? peer);
    const batch = async () => admission === undefined && !sibling ? await store.forTarget(target, MAX_RELAY_BATCH)
      : (await store.forTarget(target, Number.MAX_SAFE_INTEGER))
        .filter(({ kind }) => admission === undefined || (kind === ADMISSION_KIND) === admission)
        .filter(({ kind }) => !sibling || relayKind(kind)?.target !== "device")
        .slice(0, MAX_RELAY_BATCH);
    try {
      if (ctx.trace.active && store.expireIds !== undefined) {
        for (const item of await store.expireIds(ctx.clock.now())) ctx.trace.emit({ kind: "expired", item });
      } else {
        await store.expire(ctx.clock.now());
      }
      let items = await batch();
      if (items.length === 0) return true;
      if (!visible()) return false;
      const opened = offered === undefined ? await openSession(ctx, peer, { device }) : undefined;
      if (typeof opened === "string") return false;
      const session = offered ?? opened;
      if (session === undefined) return false;
      try {
        while (items.length > 0 && visible()) {
          if (provesTarget !== undefined && !await provesTarget()) return false;
          await session.send({
            type: "haruspex:relay-items",
            v: 1,
            items: items.map(({ id, kind, payload, suite, slot }) => ({
              id, kind, payload: base64url(payload), ...(suite !== "none" && { suite }),
              ...(slot !== undefined && { slot }),
            })),
          });
          if (ctx.trace.active) {
            ctx.trace.emit({ kind: "delivered", items: items.map(({ id }) => id), peer, direction: "out" });
          }
          const reply = await session.reply();
          const taken = reply?.type === "haruspex:relay-taken"
            ? items.filter((item) => reply.ids.includes(item.id)).map((item) => item.id)
            : [];
          if (taken.length > 0) {
            await store.remove(target, taken);
            if (ctx.trace.active) ctx.trace.emit({ kind: "taken", items: [...taken], peer });
          }
          if (taken.length < items.length) return false;
          items = await batch();
        }
      } finally {
        opened?.close();
      }
      return visible();
    } finally {
      pushing.delete(key);
    }
  }

  async function pull(peer: PeerKey): Promise<void> {
    const session = await openSession(ctx, peer, { pulls });
    if (typeof session === "string") return;
    try {
      for (let message = await session.reply(); message !== undefined && !closed; message = await session.reply()) {
        if (message.type === "haruspex:relay-put") {
          ctx.emergent("relay_unexpected_put", "a relay-put on a pull stream was dropped");
          return;
        }
        if (message.type !== "haruspex:relay-items") return;
        const ids = await receiveRelayItems(ctx, peer, message, true);
        if (!ids.length) return;
        await session.send({ type: "haruspex:relay-taken", v: 1, ids });
      }
    } finally {
      session.close();
    }
  }

  async function relayInfo(relay: PeerKey): Promise<RelayLimits | undefined> {
    const session = await openSession(ctx, relay, { relayAppInfo: true, refreshApps: false })
      .catch(() => "unreachable" as const);
    if (typeof session === "string") return undefined;
    try {
      if (session.version < 2) return undefined;
      await session.send({ type: "haruspex:relay-info", v: 2 });
      const reply = await session.reply();
      return reply?.type === "haruspex:relay-limits" ? reply : undefined;
    } catch {
      return undefined;
    } finally {
      session.close();
    }
  }

  async function refreshAppProviders(relay: PeerKey, appIds: readonly string[], allowBind: boolean): Promise<void> {
    const info = await relayInfo(relay);
    if (info?.apps === undefined || info.apps === "any") return;
    for (const app of appIds) {
      const registered = await ctx.inbox.getApp(app);
      if (!registered.ok) throw new Error("app registry unavailable");
      if (registered.value === null) continue;
      const expectedKey = registered.value.relay?.key;
      const provides = info.apps.includes(app);
      if (expectedKey !== relay && !(allowBind && provides)) continue;
      const updated = await ctx.inbox.refreshAppRelay(app, expectedKey, {
        key: relay, provides, checkedAt: ctx.clock.now(),
      });
      if (!updated.ok) throw new Error("app registry unavailable");
    }
  }

  async function refreshRegisteredAppProviders(): Promise<void> {
    const byRelay = new Map<PeerKey, string[]>();
    for (const { app, key } of await usedAppRelays()) {
      const apps = byRelay.get(key) ?? [];
      apps.push(app);
      byRelay.set(key, apps);
    }
    for (const [relay, apps] of byRelay) await refreshAppProviders(relay, apps, false);
  }

  async function refreshAppsForRelay(relay: PeerKey): Promise<void> {
    const registered = await ctx.inbox.listApps();
    if (!registered.ok) throw new Error("app registry unavailable");
    const apps = registered.value.filter(app => app.relay?.key === relay).map(app => app.app);
    if (apps.length) await refreshAppProviders(relay, apps, false);
  }

  async function refreshAppProvider(app: string, relay: PeerKey): Promise<void> {
    await refreshAppProviders(relay, [app], true);
  }

  /** with `strangersOnly`, a visible peer skips friend relays: they hear our presence and push then. */
  async function discover(strangersOnly = false): Promise<void> {
    const mine = await usedAppRelays();
    // a friend on another relay hub for the same app holds there for this peer.
    const configured = [...new Set(mine.map(({ key }) => key)), ...await friendRelayHubs(ctx, mine)]
      .filter(peer => peer !== ctx.key);
    const announcing = visible();
    let announcements = Promise.resolve();
    for (let offset = 0; offset < configured.length; offset += MAX_RELAYS) {
      if (closed || visible() !== announcing) return;
      await finishAll(configured.slice(offset, offset + MAX_RELAYS).map(async peer => {
        const status = liveEdge(await ctx.readSender(peer), peer)?.status;
        if (closed || visible() !== announcing) return;
        if (!announcing) {
          if (status !== "blocked") await pull(peer);
          return;
        }
        const friend = status === "accepted";
        if (strangersOnly && friend) return;
        // a linked device proves itself to a non-friend hub with the history a pull carries.
        if (!friend && ctx.options.transport.self !== ctx.key) {
          await pull(peer);
          return;
        }
        announcements = announcements.then(async () => {
          if (!visible()) return;
          const session = await openSession(ctx, peer);
          if (session === "silent") silent.add(peer);
          if (typeof session !== "string") session.close();
        });
        await announcements;
      }));
    }
  }

  /** pulls the sealed admission copies `hub` holds for this authority, through the dedicated exchange. */
  async function pullAdmission(hub: PeerKey, receive: (hub: PeerKey, item: RelayItems["items"][number]) => Promise<boolean>) {
    const session = await openSession(ctx, hub, { pulls, admission: true, refreshApps: false })
      .catch(() => "unreachable" as const);
    if (typeof session === "string") return;
    try {
      if (session.version < 2) return;
      for (let message = await session.reply(); message !== undefined && !closed; message = await session.reply()) {
        if (message.type !== "haruspex:relay-items") return;
        const ids = [];
        for (const item of message.items) {
          if (item.kind === ADMISSION_KIND && await receive(hub, item)) ids.push(item.id);
        }
        if (!ids.length) return;
        await session.send({ type: "haruspex:relay-taken", v: 1, ids });
      }
    } finally {
      session.close();
    }
  }

  /** the authority keeps its sealing keys live, then pulls from each relay hub it delegated to. */
  async function refreshAdmission(): Promise<void> {
    const admission = ctx.options.relay?.admission;
    // only the identity's own signer holds the sealing keys.
    if (admission === undefined || ctx.options.transport.self !== ctx.key) return;
    const hubs = (await admission.refresh(await usedAppRelays())).filter(hub => hub !== ctx.key);
    for (let offset = 0; !closed && offset < hubs.length; offset += MAX_RELAYS) {
      await finishAll(hubs.slice(offset, offset + MAX_RELAYS).map(hub =>
        pullAdmission(hub, (from, item) => admission.receive(from, item))));
    }
  }

  function refresh(): Promise<void> {
    void retry();
    ctx.track(hubDelivery.retry());
    // an applicant hands off again the requests its relay hub missed.
    return refreshing ??= finishAll([discover(), refreshRegisteredAppProviders(), refreshAdmission(), retryHandOffs(ctx)])
      .finally(() => { refreshing = undefined; });
  }

  function watch(): void {
    const due = ctx.clock.now() + WATCH_MS;
    watcher = ctx.clock.schedule(due as UnixMillis, () => {
      // read the clock once the advance or wake that fired this is over, so a jump announces once.
      ctx.track(Promise.resolve().then(async () => {
        if (closed) return;
        watch();
        const announce = rejoined;
        rejoined = false;
        if (ctx.clock.now() - due > LONG_GAP_MS) await refresh();
        else {
          ctx.track(hubDelivery.retry());
          if (announce) await discover(true);
          await refreshRegisteredAppProviders();
        }
        await ctx.sealed?.tick();
      }));
    });
  }

  async function handOff(binding: SocialOriginBinding, authority?: FriendProof["authority"]): Promise<boolean> {
    if (!visible()) return false;
    // the hub copy is unsealed, so it carries the name and short message only: this
    // device signs that trimmed statement again for it.
    binding = hubCopy(binding);
    const { signer } = ctx.options;
    const signed = await signer.sign(statementBytes(binding));
    const signature = signer.key !== ctx.key ? { ...signed, by: signer.key } : signed;
    const kind = friendKind(binding);
    const payload = friendPayload(binding, signature, authority);
    const target = binding.target;
    if (payload.length > MAX_RELAY_PAYLOAD_BYTES) {
      ctx.emergent("relay_payload_too_large", "the signed friend statement exceeds the relay payload limit", target);
      return false;
    }
    const now = ctx.clock.now();
    const deadline = binding.kind === "incoming_friend_request" ? binding.event.expires_at : binding.event.request_deadline;
    if (binding.kind === "friend_request_outcome") {
      await outbox.put({
        id: relayItemId(kind, payload),
        kind,
        target,
        from: ctx.key,
        payload,
        expiresAt: (binding.event.request_deadline ?? Number.MAX_SAFE_INTEGER) as UnixMillis,
        handedBy: ctx.key,
        receivedAt: now,
        suite: "none",
      }, OUTBOX_POLICY);
    }
    return (await handOffItem({
      kind, suite: "none", target, ttlMs: deadline == null ? 0 : Math.max(0, deadline - now), payload,
    })).length > 0;
  }

  /** hands `item` to up to MAX_RELAYS relays; returns the apps whose relay stored it (or held it already), each once;
   * an empty name for the hub that delivered the request an answer is for. */
  async function handOffItem(item: PreparedItem): Promise<string[]> {
    if (!visible()) return [];
    const id = relayItemId(item.kind, item.payload);
    const accepted: string[] = [];
    const ownHubs = item.kind === FRIEND_REQUEST_KIND || item.kind === FRIEND_OUTCOME_KIND;
    const relays: { readonly app?: string; readonly key: PeerKey }[] = await candidates(item.target, item.app, ownHubs);
    // an answer also goes back to the hub that delivered its request, which holds it for a
    // requester with a role there whether or not this peer has one.
    if (item.kind === FRIEND_OUTCOME_KIND && !item.target.startsWith("locator:")) {
      const via = (await ctx.read([item.target as PeerKey])).pendingRequests
        .filter(request => request.deleted_at == null && request.from.key === item.target)
        .flatMap(request => request.relayed_by == null ? [] : [request.relayed_by as PeerKey])
        .at(-1);
      if (via !== undefined && via !== ctx.key && !relays.some(({ key }) => key === via)) relays.push({ key: via });
    }
    for (const candidate of relays.filter(({ key }) => !refused.has(`${key} ${item.kind}`)).slice(0, MAX_RELAYS)) {
      const relay = candidate.key;
      if (!visible()) break;
      let anyAccepted = false;
      for (const device of await targets(ctx, relay)) {
        if (!visible()) break;
        try {
          const session = await openSession(ctx, relay, { device });
          if (session === "silent" && !ctx.devices) silent.add(relay);
          if (typeof session === "string") continue;
          try {
            const put = preparedPut({ ...item, app: candidate.app }, session.version);
            if (!visible() || put === undefined) break;
            await session.send(put);
            const ack = await session.reply();
            if (ack?.type !== "haruspex:relay-ack" || ack.id !== id) continue;
            if (ctx.trace.active) ctx.trace.emit({ kind: "handed_to_relay", item: ack.id, relay, result: ack.result });
            if (ack.result !== "refused") {
              anyAccepted = true;
              continue;
            }
            if (unusable(ack.reason)) refused.add(`${relay} ${item.kind}`);
            ctx.emergent("relay_refused", `a relay refused to hold an item: ${ack.reason ?? "no reason"}`);
          } finally {
            session.close();
          }
        } catch (error) {
          if (!ctx.devices) throw error;
          ctx.emergent("relay_device_failed", error instanceof Error ? error.message : String(error), relay);
        }
      }
      if (anyAccepted && !accepted.includes(candidate.app ?? "")) accepted.push(candidate.app ?? "");
    }
    return accepted;
  }

  /** keeps `item` in the relay outbox until one relay acks it or its ttl ends; tries at once. */
  function enqueue(item: PreparedItem) {
    const id = relayItemId(item.kind, item.payload);
    const now = ctx.clock.now();
    const { payload, target, ...rest } = item;
    // assumption: a locator names no peer, so its outbox row is filed under this peer.
    return ctx.outbox.enqueue({
      id, kind: RELAY_OUTBOX, target: target.startsWith("locator:") ? ctx.key : target as PeerKey,
      payloadRef: id, expiresAt: now + item.ttlMs,
    }, (tx) => writePrepared(tx, id, { ...rest, target, payload: base64url(payload) }, now, false));
  }

  const forget = (tx: SocialTransaction, item: OutboxItem) => writePrepared(tx, item.payloadRef, {}, ctx.clock.now(), true);
  const retry = () => ctx.track(ctx.outbox.reachable(undefined, RELAY_OUTBOX));
  ctx.outbox.register(RELAY_OUTBOX, {
    async send(entry) {
      const tx = await ctx.store.begin();
      let row;
      try {
        row = await tx.loadOpaque(PREPARED, RecordIdSchema.parse(entry.payloadRef), PREPARED_LIMITS);
      } finally {
        await tx.rollback();
      }
      const item = row === null || row.deletedAt !== null ? undefined : readPrepared(row.value);
      if (item === undefined) return { status: "cancelled" };
      if (!(await handOffItem(item)).length) return { status: "retry", reason: "no relay held the item" };
      const done = await ctx.store.begin();
      try {
        await forget(done, entry);
        await done.commit();
      } catch (error) {
        await done.rollback().catch(() => undefined);
        throw error;
      }
      return { status: "accepted" };
    },
    cancel: forget,
  });

  return {
    features: { [RELAY_ITEMS_FEATURE]: RELAY_ITEMS_VERSION },
    arrived(peer, device) {
      void retry();
      return deliver(peer, undefined, device);
    },
    servePull(peer, device, session, carried) {
      return deliver(peer, session, device, carried);
    },
    provesCarried: carriedProves,
    async serveAdmission(device, session) {
      await push(store, "admission", device, session, device, device, true);
    },
    refresh,
    refreshAppsForRelay,
    refreshAppProvider,
    handOff,
    handOffItem,
    enqueue,
    start() {
      ctx.track(refresh());
      watch();
      // the next watch tick announces to relays that are not friends, so they push what waits for us.
      online = ctx.options.transport.subscribeStatus?.(status => { rejoined ||= status === "online"; });
    },
    close() {
      closed = true;
      watcher?.();
      online?.();
      for (const cancel of pulls) cancel();
    },
  };

  /** a device that is not the identity key proves it is a live device of `identity` with signed
   * history it carried itself, checked against held revocations. nothing is kept. the twin of
   * rust `carried_proves`. */
  async function carriedProves(identity: PeerKey, device: PeerKey, carried: readonly DeviceOp[]): Promise<boolean> {
    const directory = ctx.devices;
    const options = ctx.options.devices;
    if (directory === undefined || options === undefined || identity === device || !carried.length ||
        !await hostsApps()) return false;
    try {
      const held = await directory.held(identity);
      if (held.length) {
        const known = await replayAuthority(identity, held, [], options);
        if (!known || known.set.retired ||
            known.set.devices.some(({ key, status }) => key === device && status === "removed")) return false;
      }
      const replayed = await replayAuthority(identity, held, carried, options);
      if (!replayed || replayed.set.retired ||
          !replayed.set.devices.some(({ key, status }) => key === device && status === "active")) return false;
      for (const other of await options.ops.identities()) {
        if (other === identity) continue;
        const set = await directory.setFor(other);
        if (other === device || set?.devices.some(({ key }) => key === device || key === identity)) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  async function hostsApps(): Promise<boolean> {
    const hosted = ctx.options.relay?.hostedApps;
    if (hosted !== undefined) return hosted.length > 0;
    const registered = await ctx.inbox.listApps();
    return registered.ok && registered.value.some(app => app.relay?.key === ctx.key && app.relay.provides);
  }

  /** the pulling key proves itself as `peer`, or has active device evidence binding it to `peer`:
   * held history, or the signed history the device carried on this session. the hub's
   * delivery pass checks each handing device the same way. the twin of rust `proves_target`. */
  async function provesTarget(peer: PeerKey, device: PeerKey, carried?: readonly DeviceOp[]): Promise<boolean> {
    const directory = ctx.devices;
    if (directory === undefined) return device === peer;
    const sender = await directory.resolve(device);
    if (sender.kind === "friend") return sender.identity === peer;
    if (sender.kind !== "unknown" || !await hostsApps()) return false;
    if (carried !== undefined) return await carriedProves(peer, device, carried);
    const appDevice = await directory.resolve(device, true);
    if (appDevice.kind === "friend") return appDevice.identity === peer;
    if (appDevice.kind !== "unknown" || device !== peer) return false;
    for (const identity of await ctx.options.devices!.ops.identities()) {
      const set = await directory.setFor(identity);
      if (identity === device || set?.devices.some(({ key }) => key === device)) return false;
    }
    return true;
  }

  async function deliver(peer: PeerKey, session?: RelayExchange, device?: PeerKey, carried?: readonly DeviceOp[]): Promise<void> {
    const complete = await push(outbox, "outbox", peer, session, device);
    if (session !== undefined && !complete) return;
    if (visible() && await hostsApps()) {
      const currentDevice = device ?? peer;
      const targets = currentDevice === peer ? [peer] : [peer, currentDevice];
      for (const target of targets) {
        const proves = () => provesTarget(peer, currentDevice, carried);
        if (!await push(store, "held", peer, session, device, target, false, proves)) return;
      }
    }
  }
}
