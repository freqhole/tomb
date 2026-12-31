import { isBarred } from "../../devices/resolve.js";
import { parsePeerKey, type PeerKey } from "../../identity/index.js";
import { logger } from "../../log.js";
import { FREQHOLE_ROLE_HIERARCHY, hasAtLeastRole } from "../../permissions/index.js";
import { decodeWithRegistry, encodeMessageWithRegistry } from "../../protocol/codec.js";
import {
  AppAccessReplySchema, AppAccessRequestSchema, type AppAccessReply, type AppAccessRequest,
  AppLeaveReplySchema, AppLeaveRequestSchema, type AppLeaveReply, type AppLeaveRequest,
} from "../../protocol/codegen/schema.js";
import type { KindEntry } from "../../protocol/messages.js";
import { reserveHaruspexKinds } from "../../protocol/registry.js";
import { UnixMillisSchema } from "../../social/core/primitives.js";
import type { Stream } from "../../transport/ports.js";
import type { PeerResult } from "../api.js";
import type { AppAccessStatus } from "../joined-apps/schema.js";
import type { CoreContext } from "./context.js";
import { dialDevice, targets } from "./devices/dial.js";
import { hasJoinedApp, joinedAppRevision, readJoinedApps, writeJoinedApp } from "./joined-apps.js";
import { appPeerAllowed } from "./reachability/inbound.js";

/** the shared knock/invite acceptance path; registry metadata is not an access grant. */
export async function acceptAppAccess(ctx: CoreContext, app: string, authority: PeerKey): Promise<void> {
  const registered = await ctx.inbox.registerApp({ app, name: app, version: 1, kinds: [] }, { ifAbsent: true });
  if (!registered.ok) throw new Error("app registration failed");
  await writeJoinedApp(ctx, authority, app, true);
  ctx.track(ctx.relay.refreshAppProvider(app, authority));
  ctx.options.onChange?.();
}

type Request = AppLeaveRequest | AppAccessRequest;
type Reply = AppLeaveReply | AppAccessReply;
const appAccessKinds = reserveHaruspexKinds<KindEntry<Request | Reply>>([
  { ty: "haruspex:app-access-request", request: true, max_v: 1, encode: AppAccessRequestSchema.parse, decode: AppAccessRequestSchema.parse },
  { ty: "haruspex:app-access-reply", request: false, max_v: 1, encode: AppAccessReplySchema.parse, decode: AppAccessReplySchema.parse },
  { ty: "haruspex:app-leave-request", request: true, max_v: 1, encode: AppLeaveRequestSchema.parse, decode: AppLeaveRequestSchema.parse },
  { ty: "haruspex:app-leave-reply", request: false, max_v: 1, encode: AppLeaveReplySchema.parse, decode: AppLeaveReplySchema.parse },
]);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const MAX_REPLY_BYTES = 4096;
const failed = (detail: string) => ({ ok: false as const, reason: "failed" as const, detail });
const unreachable = "app authority is unreachable";
const unconfirmed = "app leave was not confirmed";
const log = logger("peer.app-access");

async function exchange(ctx: CoreContext, authority: PeerKey, request: Request, pending?: Set<() => void>) {
  const check = request.type === "haruspex:app-access-request";
  async function allowed() {
    if (await ctx.freezeIfRetired() || !await appPeerAllowed(ctx, authority) ||
        !(await targets(ctx, authority)).includes(authority) ||
        !(await targets(ctx, ctx.key)).includes(ctx.options.transport.self)) return false;
    if (!check) return true;
    const endpoint = await ctx.devices?.resolve(authority, true);
    return !isBarred(endpoint) && endpoint?.kind !== "own_sibling" &&
      (endpoint?.kind !== "friend" || endpoint.identity === authority);
  }

  let stream: Stream | undefined;
  let expired = false;
  let abort!: () => void;
  const timeout = new Promise<{ failure: string }>((resolve) => {
    abort = () => {
      expired = true;
      resolve({ failure: unreachable });
      stream?.close();
    };
  });
  const cancel = ctx.clock.schedule(UnixMillisSchema.parse(ctx.clock.now() + 5_000), abort);
  pending?.add(abort);
  async function direct(): Promise<{ reply: Reply } | { failure: string }> {
    if (!await allowed() || expired) return { failure: unreachable };
    const opened = await dialDevice(ctx, authority, authority);
    if (!opened) return { failure: unreachable };
    if (expired) {
      opened.close();
      return { failure: unreachable };
    }
    stream = opened;
    await opened.send(encodeMessageWithRegistry({ kind: "core", message: request }, appAccessKinds));
    const next = await opened.frames()[Symbol.asyncIterator]().next();
    if (next.done) {
      log.debug("missing-reply", "app authority closed without a reply");
      return { failure: unconfirmed };
    }
    // this caller-opened stream accepts one bounded, correlated reply, even if unsolicited traffic filled its budget.
    if (next.value.byteLength > MAX_REPLY_BYTES) {
      log.debug("oversize-reply", "app authority reply exceeds the size limit");
      return { failure: unconfirmed };
    }
    if ((check && !await allowed()) || expired) {
      log.debug("authority-unavailable", "app authority is no longer available for this exchange");
      return { failure: unconfirmed };
    }
    try {
      const decoded = decodeWithRegistry(JSON.parse(decoder.decode(next.value)), appAccessKinds);
      const reply = decoded.kind === "message" && decoded.message.kind === "core" && decoded.message.message;
      const replyType = check ? "haruspex:app-access-reply" : "haruspex:app-leave-reply";
      if (reply && reply.type === replyType && reply.requestId === request.requestId && reply.app === request.app) return { reply };
    } catch {
      log.debug("malformed-reply", "app authority reply could not be decoded");
      return { failure: unconfirmed };
    }
    log.debug("unexpected-reply", "app authority reply does not match the request");
    return { failure: unconfirmed };
  }
  try {
    return await Promise.race([direct(), timeout]);
  } catch {
    log.debug("exchange-unavailable", "app authority exchange failed");
    return { failure: unreachable };
  } finally {
    cancel();
    pending?.delete(abort);
    stream?.close();
  }
}

export async function leaveApp(ctx: CoreContext, to: string, app: string): Promise<PeerResult> {
  const endpoint = parsePeerKey(to);
  const parsed = AppLeaveRequestSchema.safeParse({
    type: "haruspex:app-leave-request", v: 1, requestId: ctx.ids.next("app-leave"), app,
  });
  if (!endpoint.ok || !parsed.success) return failed("invalid app leave request");
  const authority = endpoint.peer_key;
  if (authority === ctx.key || !await hasJoinedApp(ctx.store, app, authority)) {
    return failed("app is not joined at this authority");
  }
  const result = await exchange(ctx, authority, parsed.data);
  if ("failure" in result) return failed(result.failure);
  if (result.reply.type !== "haruspex:app-leave-reply" || !result.reply.left) return failed("app leave refused");
  if (await writeJoinedApp(ctx, authority, app, false)) ctx.options.onChange?.();
  return { ok: true };
}

/**
 * parses one direct app access request and sends the correlated reply `decide` gives for its app;
 * `undefined` stays silent. returns whether a reply was sent.
 */
export async function replyAppAccess(
  frame: Uint8Array, stream: Stream, decide: (app: string) => Promise<boolean | undefined>,
): Promise<boolean> {
  try {
    const request = AppAccessRequestSchema.safeParse(JSON.parse(decoder.decode(frame)));
    if (!request.success) {
      log.debug("invalid-request", "invalid app access request");
      return false;
    }
    const { app, requestId } = request.data;
    const hasAccess = await decide(app);
    if (hasAccess === undefined) return false;
    await stream.send(encodeMessageWithRegistry({ kind: "core", message: {
      type: "haruspex:app-access-reply", v: 1, app, requestId, hasAccess,
    } }, appAccessKinds));
    return true;
  } catch {
    log.warn("answer-failed", "could not answer app access request");
    return false;
  }
}

/** a bare direct request names only the app; the transport/directory supplies the person. */
export async function answerAppAccess(
  ctx: CoreContext, device: PeerKey, from: PeerKey | undefined, frame: Uint8Array, stream: Stream,
) {
  const { adminAuthority } = ctx.options;
  if (!adminAuthority || device === ctx.key || from === ctx.key || ctx.versions.refusal(from ?? device)) return;
  await replyAppAccess(frame, stream, async app => {
    const hasAccess = await adminAuthority.withResource({ kind: "app", id: app }, async session => {
      if (session.identity !== ctx.key) return undefined;
      if (from === undefined || !await appPeerAllowed(ctx, device) ||
          (device !== from && !await appPeerAllowed(ctx, from))) return false;
      const role = await session.roleOf(from);
      return role !== null && hasAtLeastRole(FREQHOLE_ROLE_HIERARCHY, role, "viewer");
    });
    return ctx.retired || ctx.reachability === "nobody" ? undefined : hasAccess;
  });
}

export function createAppAccess(ctx: CoreContext) {
  const pending = new Map<string, Promise<AppAccessStatus>>();
  const exchanges = new Set<() => void>();
  let closed = false;

  async function check(to: string, app: string, joinedOnly = false): Promise<AppAccessStatus> {
    const key = parsePeerKey(to);
    if (!key.ok || key.peer_key === ctx.key || closed) return "unconfirmed";
    const authority = key.peer_key;
    try {
      const revision = await joinedAppRevision(ctx.store, app, authority);
      if (closed || (joinedOnly && revision === undefined)) return "unconfirmed";
      const id = JSON.stringify([authority, app, revision]);
      const checking = pending.get(id);
      if (checking) return await checking;
      const request = AppAccessRequestSchema.safeParse({
        type: "haruspex:app-access-request", v: 1, requestId: ctx.ids.next("app-access"), app,
      });
      if (!request.success) {
        log.debug("invalid-query", "invalid app access query");
        return "unconfirmed";
      }
      const work = exchange(ctx, authority, request.data, exchanges).then(async (result): Promise<AppAccessStatus> => {
        if (closed || "failure" in result || result.reply.type !== "haruspex:app-access-reply") return "unconfirmed";
        if (result.reply.hasAccess) return "granted";
        if (revision !== undefined) {
          if (!await writeJoinedApp(ctx, authority, app, false, revision)) return "unconfirmed";
          ctx.options.onChange?.();
        }
        return "no_access";
      }).finally(() => pending.delete(id));
      pending.set(id, work);
      return await work;
    } catch {
      log.warn("check-failed", "could not reconcile app access");
      return "unconfirmed";
    }
  }
  // background passes are kept out of `ctx.track`, so a silent host never holds a snapshot read; `settled` waits for them.
  const running = new Set<Promise<void>>();
  return {
    check,
    arrived(authority?: PeerKey) {
      if (closed || ctx.reachability === "nobody") return;
      const work = readJoinedApps(ctx.store)
        .then(apps => Promise.all(apps.filter(row => authority === undefined || row.authority === authority)
          .map(row => check(row.authority, row.app, true))))
        .then(() => undefined, () => { log.warn("list-failed", "could not read joined apps for access reconciliation"); })
        .finally(() => running.delete(work));
      running.add(work);
    },
    /** waits for every background pass; resolves whether there was one. */
    async settled() {
      const had = running.size > 0;
      while (running.size > 0) await Promise.all([...running]);
      return had;
    },
    close() {
      closed = true;
      for (const abort of exchanges) abort();
    },
  };
}
