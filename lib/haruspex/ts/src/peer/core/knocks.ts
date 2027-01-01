import { parsePeerKey, type PeerKey } from "../../identity/index.js";
import { requesterStatusReply, sendKnock } from "../../knock/requester.js";
import { acceptKnock, denyKnock, ignoreKnock } from "../../knock/responder.js";
import { scopeEqual } from "../../knock/rows.js";
import { KnockConflictError, type KnockRecord, type KnockScope, type KnockTransport } from "../../knock/types.js";
import { decodeRequesterKnockOutcomeV1, encodeRequesterKnockOutcomeV1 } from "../../protocol/client/requester-knock.js";
import { WireKnockScopeSchema } from "../../protocol/schema.js";
import { UnixMillisSchema } from "../../social/core/primitives.js";
import { liveEdge } from "../../social/friend/edge.js";
import { readRequestProfile, REQUEST_PROFILE_KEY, type ContactProfile } from "../../social/profile/contact-profile.js";
import { validRequestIntro } from "../../social/request/wire.js";
import type { KnockFailure, KnockService, PeerAccess } from "../access.js";
import type { CoreContext } from "./context.js";
import { dialIdentity, targets } from "./devices/dial.js";
import { isFriend } from "./devices/directory.js";
import { appRequestProof } from "./invites.js";
import { requestProfile } from "./profile/index.js";
import { mutualsTicketExt } from "./profile/mutuals.js";
import { decodeWire, encodeWire } from "./relay/session.js";
import { handOffRequest } from "./relay/admission.js";
import { signIntent, STORED_CARD, STORED_INTENT, storedRequest } from "./admission.js";
import { acceptAppAccess } from "./app-access.js";
import { appPeerAllowed } from "./reachability/inbound.js";

const failure = (reason: KnockFailure["reason"], detail: string): KnockFailure => ({ ok: false, reason, detail });
const PENDING_LIMIT = 256;
const PER_PEER_LIMIT = 8;
const REPLY_TIMEOUT_MS = 5_000;

const friend = async (ctx: CoreContext, from: PeerKey) => isFriend(liveEdge(await ctx.readSender(from), from)?.status);
const validAppScope = (app: string | undefined, scope: KnockScope) => app === undefined ||
  (app.length > 0 && [...app].length <= 256 && scope.kind === "resource" && scope.resourceId === app);

/** no device of the authority could be dialled: the one failure a relay hub copy answers. */
class Undialled extends Error {
  constructor() {
    super("peer is not reachable");
  }
}

export function createKnocks(ctx: CoreContext): KnockService {
  const store = ctx.options.knockStore;
  const checking = new Set<string>();
  let tail: Promise<unknown> = Promise.resolve();
  function serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = tail.then(work);
    tail = next.catch(() => undefined);
    return next;
  }
  const changed = () => ctx.options.onChange?.();
  const available = () => ctx.reachability !== "nobody";
  const targetAllowed = (to: PeerKey, app?: string) =>
    app === undefined ? admit(to, false) : appPeerAllowed(ctx, to);

  async function applyOutcome(from: PeerKey, reply: ReturnType<typeof decodeRequesterKnockOutcomeV1>) {
    if (!store || !reply || reply.status === "pending" || !await targetAllowed(from, reply.app)) return false;
    const held = await store.getKnock(reply.knockId);
    const heldApp = typeof held?.metadata?.app === "string" ? held.metadata.app : undefined;
    if (held?.direction !== "outbound" || held.nodeId !== from || held.status !== "pending" ||
        held.dismissedAt !== undefined || reply.app !== heldApp) return false;
    await store.recordDecision(held.id, { outcome: reply.status === "accepted" ? "accepted" : "denied",
      byNodeId: from, at: ctx.clock.now() });
    if (reply.status === "accepted" && heldApp !== undefined) await acceptAppAccess(ctx, heldApp, from);
    changed();
    return true;
  }

  async function exchange(to: string, request: Parameters<KnockTransport["sendKnock"]>[1]) {
    const key = parsePeerKey(to);
    if (!key.ok) throw new Error("peer is not reachable");
    const authority = key.peer_key;
    const allowed = () => targetAllowed(authority, request.app);
    if (!await allowed()) throw new Error("peer is not reachable");
    if (!validAppScope(request.app, request.scope)) throw new Error("invalid app resource");
    if (ctx.devices && !(await ctx.devices.active(ctx.key)).includes(ctx.options.transport.self)) {
      throw new Error("the sending device is not active");
    }
    const scope = WireKnockScopeSchema.parse(request.scope);
    const opened = await dialIdentity(ctx, authority);
    if (!opened) throw new Undialled();
    const { device, stream } = opened;
    const cancel = ctx.clock.schedule(UnixMillisSchema.parse(ctx.clock.now() + REPLY_TIMEOUT_MS), () => stream.close());
    try {
      await ctx.deviceExchange?.announce(authority, device, stream);
      if (!await allowed()) throw new Error("peer is not reachable");
      await stream.send(encodeWire({
        type: "knock-request", v: 1, nodeId: ctx.key, knockId: request.knockId,
        message: request.message ?? "", scope, app: request.app,
        ext: request.app === undefined ? undefined
          : { ...await appRequestExt(authority, request.knockId), ...await mutualsTicketExt(ctx, authority) },
        authority: request.app === undefined ? undefined : await appRequestProof(ctx),
      }));
      for await (const frame of stream.frames()) {
        if (!ctx.inboundBudget.allow(device) || !await allowed() || !(await targets(ctx, authority)).includes(device)) break;
        const reply = decodeWire(frame);
        if (reply?.type === "knock-ack" && reply.knockId === request.knockId && reply.ackerNodeId === authority) return reply;
        if (reply?.type === "knock-outcome" && reply.knockId === request.knockId) {
          const outcome = decodeRequesterKnockOutcomeV1(reply);
          if (outcome && outcome.app === request.app && outcome.status !== "pending") {
            if (await serialize(() => applyOutcome(authority, outcome))) return outcome;
            break;
          }
        }
      }
      throw new Error("knock was not acknowledged");
    } finally {
      cancel();
      stream.close();
    }
  }

  // an app knock resends the card and signed intent fixed when it was created, so every retry is
  // the same signed request; an older row or one this device cannot resend keeps the plain card.
  async function appRequestExt(authority: PeerKey, knockId: string) {
    const held = await store?.getKnock(knockId);
    const stored = held?.direction === "outbound" && held.nodeId === authority
      ? storedRequest(ctx.options.signer.key, ctx.clock.now(), held.metadata) : undefined;
    return stored ?? await requestProfile(ctx, authority);
  }

  async function signedKnock(to: PeerKey, knockId: string, scope: KnockScope, message: string, app: string) {
    const card = (await requestProfile(ctx, to))?.[REQUEST_PROFILE_KEY] as ContactProfile | undefined;
    const wire = WireKnockScopeSchema.parse(scope);
    const intent = await signIntent(ctx.key, ctx.options.signer, ctx.clock.now(), {
      id: knockId, authority: to, app, op: "knock",
      ...(wire.kind === "resource" && wire.requestedRole !== undefined && { role: wire.requestedRole }),
      card, message,
    });
    return intent === undefined ? undefined : { [STORED_CARD]: card ?? null, [STORED_INTENT]: intent };
  }

  const transport: KnockTransport = {
    async sendKnock(to, request) {
      const reply = await exchange(to, request);
      if ("ackerNodeId" in reply) return reply;
      throw new Error("expected a delivery acknowledgement");
    },
    async checkKnockStatus(to, request) {
      const reply = await exchange(to, request);
      return "status" in reply ? reply : { knockId: reply.knockId, status: "pending" };
    },
  };

  async function knock(text: string, scope: KnockScope, message = "", app?: string) {
    if (!store) return failure("unavailable", "no knock store configured");
    const key = parsePeerKey(text);
    if (!key.ok || key.peer_key === ctx.key || !WireKnockScopeSchema.safeParse(scope).success ||
        !validRequestIntro(message) || !validAppScope(app, scope)) {
      return failure("refused", "invalid knock");
    }
    const to = key.peer_key;
    try {
      if (!await targetAllowed(to, app)) {
        return failure("unreachable", `direct ${app === undefined ? "friend" : "app"} transport is unavailable`);
      }
      const pending = (await store.listPending()).filter(({ direction }) => direction === "outbound");
      if (pending.length >= PENDING_LIMIT || pending.filter(({ nodeId }) => nodeId === to).length >= PER_PEER_LIMIT) {
        return failure("refused", "outbound knock limit reached");
      }
      const knockId = ctx.ids.next("knock");
      const metadata = app === undefined ? undefined : await signedKnock(to, knockId, scope, message, app);
      let undialled = false;
      const { record, deliveryAck } = await sendKnock(store, {
        ...transport,
        async sendKnock(peer, request) {
          try {
            return await transport.sendKnock(peer, request);
          } catch (error) {
            undialled = error instanceof Undialled;
            throw error;
          }
        },
      }, to, {
        knockId, scope, message, ...(app === undefined ? {} : { app }), ...(metadata && { metadata }),
      }, ctx.clock.now());
      if (!deliveryAck && undialled && app !== undefined) {
        try {
          await handOffRequest(ctx, to, app, record);
        } catch (error) {
          ctx.emergent("admission_hand_off_failed", error instanceof Error ? error.message : String(error), to);
        }
      }
      changed();
      return deliveryAck ? { ok: true as const, value: record.id } : failure("unreachable", "knock pending without acknowledgement");
    } catch (error) {
      return error instanceof KnockConflictError ? failure("already_pending", "a knock for this scope is pending") :
        failure("failed", error instanceof Error ? error.message : String(error));
    }
  }

  const api: PeerAccess = {
    knock: (to, scope, message = "") => knock(to, scope, message),
    knockForApp: (app, to, scope, message = "") => knock(to, scope, message, app),
    async respondToKnock(id, decision, options) {
      if (!store) return failure("unavailable", "no knock store configured");
      try {
        const record = await store.getKnock(id);
        if (record?.direction !== "inbound" || record.status !== "pending" || record.dismissedAt !== undefined ||
            record.metadata?.app != null) {
          return failure("not_found", "pending knock not found");
        }
        const peer = parsePeerKey(record.nodeId);
        if (!peer.ok) return failure("refused", "invalid requester");
        if (decision === "ignore") {
          const tx = await ctx.store.begin();
          try {
            const marker = await ctx.syncStore.writeIgnoredIdentity(tx, peer.peer_key, ctx.clock.now());
            await tx.commit();
            if (ctx.sync) ctx.track(ctx.sync.push([marker]));
          } catch (error) {
            await tx.rollback().catch(() => undefined);
            throw error;
          }
          await ignoreKnock(store, id);
          changed();
          return { ok: true };
        }
        if (decision !== "accept" && decision !== "deny") return failure("refused", "invalid knock decision");
        if (decision === "accept") {
          const role = options?.role ?? (record.scope.kind === "resource" ? record.scope.requestedRole : undefined);
          if (role === "admin" || role === "root") return failure("strong_required", "privileged grants require strong authorization");
          if (role !== undefined || options?.expiresAt !== undefined || record.scope.kind === "resource") {
            return failure("unavailable", "no resource grant store configured");
          }
        }
        const now = ctx.clock.now();
        const resolved = decision === "accept" ? await acceptKnock(store, id, () => ({}), ctx.key, now)
          : await denyKnock(store, id, ctx.key, now);
        changed();
        if (available() && (record.metadata?.app !== undefined || await friend(ctx, peer.peer_key))) {
          ctx.track(ctx.send(peer.peer_key, encodeRequesterKnockOutcomeV1(requesterStatusReply(resolved))));
        }
        return { ok: true };
      } catch (error) {
        return failure("failed", error instanceof Error ? error.message : String(error));
      }
    },
  };

  return {
    api,
    async records(): Promise<KnockRecord[]> {
      if (!store) return [];
      const records = (await store.listAll()).filter(({ dismissedAt }) => dismissedAt === undefined);
      return ["inbound", "outbound"].flatMap((direction) =>
        records.filter((row) => row.direction === direction).slice(0, PENDING_LIMIT).map(row => {
          const profile = row.direction === "inbound" && typeof row.metadata?.app === "string"
            ? readRequestProfile(row.metadata[REQUEST_PROFILE_KEY]) : undefined;
          return profile ? { ...row, profile } : row;
        }));
    },
    async receive(from, message, stream) {
      if (!store) return false;
      return serialize(async () => {
        if (message.type === "knock-outcome") return applyOutcome(from, decodeRequesterKnockOutcomeV1(message));
        if (message.app !== undefined || !await admit(from, true)) return false;
        const { knockId: id, scope, message: text } = message;
        if (message.nodeId !== from || !id || id.length > 256 || !validRequestIntro(text)) return false;
        const existing = await store.getKnock(id);
        if (existing && (existing.direction !== "inbound" || existing.nodeId !== from ||
          !scopeEqual(existing.scope, scope) || existing.message !== text ||
          existing.dismissedAt !== undefined)) return false;
        if (!existing) {
          if (!await store.mergeKnock({
            id, nodeId: from, direction: "inbound", scope, message: text, createdAt: ctx.clock.now(),
            status: "pending", decisions: [],
          })) return false;
          const pending = (await store.listPending()).filter(({ direction }) => direction === "inbound")
            .sort((a, b) => b.createdAt - a.createdAt || Number(b.id === id) - Number(a.id === id));
          const excess = new Set(pending.filter(({ nodeId }) => nodeId === from).slice(PER_PEER_LIMIT));
          const retained = pending.filter((row) => !excess.has(row));
          for (const row of retained.slice(PENDING_LIMIT)) excess.add(row);
          for (const row of excess) {
            await ignoreKnock(store, row.id);
            ctx.emergent("pending_knocks_full", "the pending knock list is full; the oldest knock was ignored", from, row.id);
          }
          changed();
          if ([...excess].some((row) => row.id === id)) return false;
        }
        if (!await admit(from, true)) return false;
        await stream.send(encodeWire(existing?.status && existing.status !== "pending"
          ? encodeRequesterKnockOutcomeV1(requesterStatusReply(existing))
          : { type: "knock-ack", v: 1, knockId: id, ackerNodeId: ctx.key }));
        return true;
      });
    },
    async arrived(from) {
      if (!store || !available()) return;
      const pending = await store.listPending();
      for (const row of pending) {
        if (row.direction !== "outbound" || (from !== undefined && row.nodeId !== from) || checking.has(row.id)) continue;
        checking.add(row.id);
        try {
          await transport.checkKnockStatus(row.nodeId, {
            knockId: row.id, scope: row.scope, message: row.message,
            app: typeof row.metadata?.app === "string" ? row.metadata.app : undefined,
          });
        } catch { /* retain the pending request until the next admitted arrival */ }
        finally { checking.delete(row.id); }
      }
    },
  };

  async function admit(from: PeerKey, request: boolean) {
    if (!store || !available() || (request && ctx.knocks === "off") || !await friend(ctx, from)) return false;
    if (!request || !await ctx.isIgnoredIdentity(from)) return true;
    ctx.requestSuppressed();
    return false;
  }
}
