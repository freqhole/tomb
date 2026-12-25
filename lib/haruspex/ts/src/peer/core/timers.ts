// retry and expiry timers. everything goes through the injected clock, and a timer's callback
// does its sending from memory so a manual clock can drive a whole advance deterministically.

import { sha256 } from "@noble/hashes/sha256.js";

import type { PeerKey } from "../../identity/index.js";
import { UnixMillisSchema } from "../../social/core/primitives.js";
import { friendRequestBody, outboundIntroduction, type WireBody } from "../../social/request/wire.js";
import type { Cancel } from "../ports.js";
import type { CoreContext, Timers } from "./context.js";
import { scopeFor } from "./ids.js";
import { updateProfile } from "./profile/index.js";

// policy-free constants for now: the first resend waits 30s, then doubles up to one hour.
const FIRST_RETRY_MS = 30_000;
const MAX_RETRY_MS = 3_600_000;
// reachability can trigger a resend at most this often per peer, which ends resend ping-pong.
const MIN_FLUSH_GAP_MS = 5_000;

interface Retry {
  readonly to: PeerKey;
  readonly body: WireBody;
  readonly deadline: number;
  attempt: number;
  cancel: Cancel;
}

export function createTimers(ctx: CoreContext): Timers {
  const retries = new Map<string, Retry>();
  const lastFlush = new Map<PeerKey, number>();
  let expiry: { at: number; cancel: Cancel } | undefined;
  let statusClear: { at: number; cancel: Cancel } | undefined;
  let closed = false;

  function arm(id: string, retry: Retry): void {
    // up to a tenth earlier, fixed per request and attempt, so peers that went offline together
    // do not all retry on the same tick.
    const backoff = Math.min(FIRST_RETRY_MS * 2 ** retry.attempt, MAX_RETRY_MS);
    const jitter = sha256(new TextEncoder().encode(`${id}:${backoff}`))[0] / 2560;
    const delay = Math.round(backoff * (1 - jitter));
    retry.cancel = ctx.clock.schedule(UnixMillisSchema.parse(ctx.clock.now() + delay), () => fire(id));
  }

  function fire(id: string): void {
    const retry = retries.get(id);
    if (retry === undefined || closed) return;
    if (ctx.reachability === "nobody" || ctx.clock.now() >= retry.deadline) {
      retries.delete(id);
      return;
    }
    // the next attempt is armed from the clock once the send settles, so a jump or a long sleep
    // costs one round, never every missed tick; a relay holding the request ends the retrying.
    retry.attempt++;
    if (ctx.trace.active) ctx.trace.emit({ kind: "retried", item: id, to: retry.to, attempt: retry.attempt });
    ctx.track(ctx.send(retry.to, retry.body).then((delivery) => {
      if (delivery !== "relayed" && !closed && retries.get(id) === retry) arm(id, retry);
    }));
  }

  async function prune(): Promise<void> {
    const snapshot = await ctx.read();
    const peers = [
      ...snapshot.pendingRequests.map((request) => request.from.key),
      ...snapshot.outboundRequests.map((request) => request.to.key),
    ];
    const result = await ctx.service.pruneExpired(
      scopeFor(ctx.key, peers.filter((peer): peer is PeerKey => peer !== null)),
      ctx.clock.now(),
    );
    if (!result.ok) ctx.emergent("prune_failed", ctx.describe(result.error));
    else if (ctx.trace.active) {
      for (const op of result.value.delta.operations) {
        if (op.op === "tombstone" && op.record_kind === "outbound_request") {
          ctx.trace.emit({ kind: "expired", item: op.id });
        }
      }
    }
    await reconcile(true);
  }

  async function reconcile(afterPrune = false): Promise<void> {
    if (closed) return;
    const snapshot = await ctx.read();
    const now = ctx.clock.now();
    const blocked = new Set(snapshot.edges
      .filter((edge) => edge.deleted_at == null && edge.status === "blocked")
      .map((edge) => edge.peer_key));
    const live = ctx.reachability === "nobody" ? [] : snapshot.outboundRequests.filter((request) =>
      request.status === "pending" && request.deleted_at == null &&
      request.expires_at != null && request.expires_at > now &&
      !blocked.has(request.to.key)
    );
    const liveIds = new Set(live.map((request) => request.id));
    for (const [id, retry] of retries) {
      if (!liveIds.has(id)) {
        retry.cancel();
        retries.delete(id);
      }
    }
    for (const request of live) {
      if (retries.has(request.id) || request.to.key === null || request.expires_at == null) continue;
      const retry: Retry = {
        to: request.to.key,
        body: friendRequestBody({
          from: ctx.key,
          introduction: { ...ctx.intro, message: outboundIntroduction(request) ?? null },
          requestId: request.id,
          sentAt: request.sent_at,
          expiresAt: request.expires_at,
        }),
        deadline: request.expires_at,
        attempt: 0,
        cancel: () => undefined,
      };
      retries.set(request.id, retry);
      // a relay already holds it: keep it for a direct flush on arrival, but stop cold calls.
      if (!ctx.relay.held(request.id)) arm(request.id, retry);
    }

    const deadlines = [...snapshot.pendingRequests, ...snapshot.outboundRequests]
      .filter((request) => request.deleted_at == null && request.expires_at != null)
      .map((request) => request.expires_at as number);
    const due = deadlines.some((deadline) => deadline <= now);
    const next = deadlines.filter((deadline) => deadline > now).sort((a, b) => a - b)[0];
    if (due && !afterPrune) {
      ctx.track(prune());
    } else if (next !== undefined && expiry?.at !== next) {
      expiry?.cancel();
      expiry = {
        at: next,
        cancel: ctx.clock.schedule(UnixMillisSchema.parse(next), () => { if (!closed) ctx.track(prune()); }),
      };
    } else if (next === undefined) {
      expiry?.cancel();
      expiry = undefined;
    }
  }

  async function flush(peer: PeerKey): Promise<void> {
    const now = ctx.clock.now();
    const last = lastFlush.get(peer);
    if (last !== undefined && now - last < MIN_FLUSH_GAP_MS) return;
    lastFlush.set(peer, now);
    for (const retry of [...retries.values()]) {
      if (retry.to === peer) await ctx.send(retry.to, retry.body);
    }
  }

  // the clear is a profile edit like any other, so friends and siblings hear of it the same way.
  function status(): void {
    const at = ctx.status?.clearAt;
    if (closed || statusClear?.at === at) return;
    statusClear?.cancel();
    statusClear = undefined;
    if (at === undefined) return;
    const clear = () => {
      if (!closed && ctx.status?.clearAt === at) ctx.track(updateProfile(ctx, { status: null }));
    };
    if (at <= ctx.clock.now()) {
      statusClear = { at, cancel: () => undefined };
      clear();
    } else {
      statusClear = { at, cancel: ctx.clock.schedule(UnixMillisSchema.parse(at), clear) };
    }
  }

  return {
    reconcile,
    flush,
    status,
    close() {
      closed = true;
      expiry?.cancel();
      statusClear?.cancel();
      for (const retry of retries.values()) retry.cancel();
      retries.clear();
    },
  };
}
