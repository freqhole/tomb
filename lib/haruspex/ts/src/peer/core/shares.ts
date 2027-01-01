import { isBarred } from "../../devices/resolve.js";
import { base64url, fromBase64url } from "../../identity/foundation/base64url.js";
import { parsePeerKey, type PeerKey } from "../../identity/index.js";
import { inboxDeterministicId, receiveDelivery, type InboxItemDelivery, type InsertResult } from "../../inbox/model.js";
import type { InboxEntryState, InboxResult, PeerInbox } from "../../inbox/read-model/contracts.js";
import { inboxDeliveryFromWire, inboxDeliveryToWire } from "../../inbox/record.js";
import { defaultSharePolicy, sendShare, type InboxDeliveryError, type InboxDeliveryPort, type ShareError } from "../../inbox/share.js";
import { logger } from "../../log.js";
import { INBOX_ITEM_KIND } from "../../protocol/client/relay.js";
import { INBOX_FEATURE, INBOX_VERSION, negotiate, type FeatureMap } from "../../protocol/features.js";
import { canonicalJson } from "../../record/canonical.js";
import { MAX_RELAY_PAYLOAD_BYTES, type RelayMessage } from "../../relay/messages.js";
import { checkLimit } from "../../social/core/limits.js";
import { MAX_UNIX_MILLIS, RecordIdSchema, UnixMillisSchema, type UnixMillis } from "../../social/core/primitives.js";
import { liveEdge } from "../../social/friend/edge.js";
import type { Stream } from "../../transport/ports.js";
import type { PeerShares, ShareFailure } from "../shares.js";
import type { CoreContext } from "./context.js";
import { dialIdentity } from "./devices/dial.js";
import { isFriend } from "./devices/directory.js";
import { decodeWire, encodeWire, type WireMessage } from "./relay/session.js";
import { refuses } from "./version/boundary.js";

const failure = (reason: Exclude<ShareFailure["reason"], "limit_reached">, detail: string) =>
  ({ ok: false, reason, detail } as const);

function sameKey(declared: string, known: PeerKey): boolean {
  const parsed = parsePeerKey(declared);
  return parsed.ok && parsed.peer_key === known;
}

async function activeFriend(ctx: CoreContext, key: PeerKey): Promise<boolean> {
  return key !== ctx.key && isFriend(liveEdge(await ctx.readSender(key), key)?.status);
}

/** intake for an already authenticated identity. */
export async function receiveShare(ctx: CoreContext, from: PeerKey, item: InboxItemDelivery):
  Promise<ShareFailure | { ok: true; value: InsertResult }> {
  try {
    const now = ctx.clock.now();
    if (!item || item.kind !== "share" || item.offer !== undefined || !RecordIdSchema.safeParse(item.sourceItemId).success ||
      !sameKey(item.from, from) ||
      !Array.isArray(item.to) || item.to.length !== 1 || !sameKey(item.to[0], ctx.key) ||
      !Array.isArray(item.open) || item.open.length !== 1 ||
      typeof item.open[0]?.url !== "string" || !item.open[0].url.trim() ||
      !Array.isArray(item.actions) || item.actions.some(action => action !== "open" && action !== "dismiss")) {
      return failure("invalid_share", "invalid share envelope");
    }
    if (!await activeFriend(ctx, from)) return failure("not_a_friend", "shares require an active friendship");
    if (!Number.isSafeInteger(item.expiresAt)) return failure("invalid_share", "invalid share expiry");
    if (item.expiresAt <= now) return failure("expired", "share has expired");
    const result = await receiveDelivery({ ...item, from, to: [ctx.key] }, now, ctx.inbox,
      { list: async () => ({ ok: true, value: [ctx.key] }) });
    if (result.ok) return result;
    const error = result.error.kind === "store" ? result.error.error.kind : result.error.kind;
    return failure(error === "unavailable" ? "failed" : "invalid_share", error);
  } catch {
    return failure("failed", "could not receive share");
  }
}

/** the admin-added notice kind; an older build refuses it as an invalid share. */
export const APP_ADDED = "app-added";

/**
 * takes an `app-added` notice only when the sender is the authenticated authority of the app and
 * it confirms this identity's access; the check reads and grants nothing.
 */
export async function receiveAppAdded(ctx: CoreContext, from: PeerKey, item: InboxItemDelivery):
  Promise<ShareFailure | { ok: true; value: InsertResult }> {
  try {
    if (!item || item.kind !== APP_ADDED || typeof item.app !== "string" || !item.app || from === ctx.key ||
      item.offer !== undefined || (item.open !== undefined && item.open.length !== 0) ||
      !RecordIdSchema.safeParse(item.sourceItemId).success || !sameKey(item.from, from) ||
      !Array.isArray(item.to) || item.to.length !== 1 || !sameKey(item.to[0], ctx.key) ||
      !Array.isArray(item.actions) || item.actions.some(action => action !== "dismiss")) {
      return failure("invalid_share", "invalid app-added notice");
    }
    if (!UnixMillisSchema.safeParse(item.expiresAt).success) return failure("invalid_share", "invalid notice expiry");
    const now = ctx.clock.now();
    if (item.expiresAt <= now) return failure("expired", "notice has expired");
    const access = await ctx.appAccess.check(from, item.app).catch(() => "unconfirmed" as const);
    if (access === "no_access") return failure("invalid_share", "sender does not confirm access");
    if (access !== "granted") return failure("unreachable", "could not confirm access");
    const result = await receiveDelivery({ ...item, from, to: [ctx.key] }, now, ctx.inbox,
      { list: async () => ({ ok: true, value: [ctx.key] }) });
    if (result.ok) return result;
    const error = result.error.kind === "store" ? result.error.error.kind : result.error.kind;
    return failure(error === "unavailable" ? "failed" : "invalid_share", error);
  } catch {
    return failure("failed", "could not receive notice");
  }
}

const inboxFeatures = { [INBOX_FEATURE]: INBOX_VERSION };
const agreesInbox = (features?: FeatureMap) => negotiate(inboxFeatures, features).supports(INBOX_FEATURE) === INBOX_VERSION;
export const offersOnlyInbox = (features?: FeatureMap) => features !== undefined &&
  Object.keys(features).length === 1 && agreesInbox(features);

export function directInboxHello(ctx: CoreContext, type: "hello" | "hello-ok"): WireMessage {
  const { agent } = ctx.versions;
  return { type, v: 1, nodeId: ctx.key, capabilities: { browse: "knock", features: inboxFeatures, ...(agent && { agent }) } };
}

const refusal = {
  invalid_share: { kind: "invalid-item", detail: "invalid share envelope, draft, or recipient" },
  not_a_friend: { kind: "not-friend", detail: "shares require active friends" },
  expired: { kind: "expired", detail: "share has expired or has an invalid expiry" },
  unreachable: { kind: "transport-unavailable", detail: "could not confirm access" },
  failed: { kind: "receive-failed", detail: "could not prepare or receive share" },
} as const;
const isRefusal = (code: string): code is keyof typeof refusal => Object.hasOwn(refusal, code);

function deliveryFailure(kind: InboxDeliveryError["kind"]): ShareFailure {
  switch (kind) {
    case "unsupported-feature":
    case "transport-unavailable": return failure("unreachable", "direct share delivery is unavailable");
    case "invalid-item":
    case "too-large": return failure("invalid_share", refusal.invalid_share.detail);
    case "not-friend": return failure("not_a_friend", refusal.not_a_friend.detail);
    case "expired": return failure("expired", refusal.expired.detail);
    case "serialization":
    case "receive-failed": return failure("failed", refusal.failed.detail);
  }
}

const deliveryError = (kind: InboxDeliveryError["kind"]) => ({ ok: false, error: { kind } } as const);
const log = logger("peer.shares.direct");

type UnavailableCondition =
  "deadline" | "no-stream" | "unexpected" | "identity" | "feature" | "version-refused" | "error"
  | "closed" | "offline" | "barred" | "unsupported-frame";

function logUnavailable(condition: UnavailableCondition): void {
  switch (condition) {
    case "deadline": return log.debug("deadline", "direct share unavailable");
    case "no-stream": return log.debug("no-stream", "direct share unavailable");
    case "unexpected": return log.debug("unexpected", "direct share unavailable");
    case "identity": return log.debug("identity", "direct share unavailable");
    case "feature": return log.debug("feature", "direct share unavailable");
    case "version-refused": return log.debug("version-refused", "direct share unavailable");
    case "error": return log.debug("error", "direct share unavailable");
    case "closed": return log.debug("closed", "direct share unavailable");
    case "offline": return log.debug("offline", "direct share unavailable");
    case "barred": return log.debug("barred", "direct share unavailable");
    case "unsupported-frame": return log.debug("unsupported-frame", "direct share unavailable");
  }
}

async function deliverDirect(ctx: CoreContext, item: InboxItemDelivery, recipient: PeerKey):
  ReturnType<InboxDeliveryPort["deliver"]> {
  if (item.from !== ctx.key || item.to.length !== 1 || item.to[0] !== recipient) return deliveryError("invalid-item");
  if (ctx.reachability === "nobody") return deliveryError("transport-unavailable");
  const deterministic = inboxDeterministicId(item.from, item.kind, item.sourceItemId);
  if (!deterministic.ok) return deliveryError("invalid-item");
  const id = deterministic.value;
  let payload: Uint8Array;
  try {
    const bytes = canonicalJson(inboxDeliveryToWire(item));
    if (bytes.byteLength > MAX_RELAY_PAYLOAD_BYTES) return deliveryError("too-large");
    payload = encodeWire({
      type: "haruspex:relay-items", v: 1, items: [{ id, kind: INBOX_ITEM_KIND, payload: base64url(bytes) }],
    });
  } catch {
    return deliveryError("serialization");
  }
  let stream: Stream | undefined;
  let expired = false;
  let awaitingReply = false;
  const unavailable = (condition: UnavailableCondition, kind: "unsupported-feature" | "transport-unavailable" = "transport-unavailable") => {
    logUnavailable(condition);
    return deliveryError(kind);
  };
  let cancel = () => {};
  const timeout = new Promise<ReturnType<typeof deliveryError>>((resolve) => {
    cancel = ctx.clock.schedule(UnixMillisSchema.parse(Math.min(ctx.clock.now() + 30_000, MAX_UNIX_MILLIS)), () => {
      expired = true;
      if (awaitingReply && stream?.closeStale) stream.closeStale();
      else stream?.close();
      resolve(unavailable("deadline"));
    });
  });
  async function exchange(): ReturnType<InboxDeliveryPort["deliver"]> {
    const opened = await dialIdentity(ctx, recipient);
    if (!opened) return unavailable("no-stream");
    const { stream: connection, device } = opened;
    stream = connection;
    if (expired) {
      connection.close();
      return deliveryError("transport-unavailable");
    }
    const frames = connection.frames()[Symbol.asyncIterator]();
    async function next() {
      awaitingReply = true;
      const frame = await frames.next().finally(() => { awaitingReply = false; });
      if (frame.done || expired) return "closed";
      if (ctx.reachability === "nobody") return "offline";
      // a dialed exchange reads only two bounded replies from the authenticated device.
      // unsolicited inbound traffic must not consume its receipt.
      if (isBarred(await ctx.devices?.resolve(device))) return "barred";
      return decodeWire(frame.value) ?? "unsupported-frame";
    }
    await connection.send(encodeWire(directInboxHello(ctx, "hello")));
    const hello = await next();
    if (typeof hello === "string") return unavailable(hello);
    if (hello.type !== "hello-ok" || hello.v !== 1) return unavailable("unexpected", "unsupported-feature");
    if (!sameKey(hello.nodeId, recipient)) return unavailable("identity", "unsupported-feature");
    if (!agreesInbox(hello.capabilities.features)) return unavailable("feature", "unsupported-feature");
    ctx.versions.observe(recipient, hello.capabilities);
    if (await refuses(ctx, recipient, INBOX_ITEM_KIND, connection, false)) return unavailable("version-refused", "unsupported-feature");
    await connection.send(payload);
    const reply = await next();
    if (typeof reply === "string") return unavailable(reply);
    if (reply.type === "haruspex:relay-taken" && reply.v === 1 && reply.ids.length === 1 && reply.ids[0] === id) {
      return { ok: true, value: "delivered" };
    }
    if (reply.type === "error" && reply.v === 1 && isRefusal(reply.code)) {
      return deliveryError(refusal[reply.code].kind);
    }
    return unavailable("unexpected");
  }
  try {
    return await Promise.race([exchange(), timeout]);
  } catch {
    return unavailable("error");
  } finally {
    cancel();
    stream?.close();
  }
}

const decoder = new TextDecoder("utf-8", { fatal: true });

export async function answerDirectShare(ctx: CoreContext, from: PeerKey, stream: Stream, message: RelayMessage) {
  async function receive(): Promise<WireMessage> {
    const error = (code: keyof typeof refusal = "invalid_share") =>
      ({ type: "error", v: 1, code, message: refusal[code].detail } as const);
    try {
      if (message.type !== "haruspex:relay-items" || message.v !== 1 || message.items.length !== 1) return error();
      const [wire] = message.items;
      if (wire.kind !== INBOX_ITEM_KIND || wire.suite !== undefined || wire.slot !== undefined ||
          wire.remaining_ttl_ms !== undefined) return error();
      const bytes = fromBase64url(wire.payload);
      if (!bytes || bytes.byteLength > MAX_RELAY_PAYLOAD_BYTES) return error();
      const item = inboxDeliveryFromWire(JSON.parse(decoder.decode(bytes)));
      const id = inboxDeterministicId(from, item.kind, item.sourceItemId);
      if (!id.ok || wire.id !== id.value) return error();
      const result = item.kind === APP_ADDED ? await receiveAppAdded(ctx, from, item) : await receiveShare(ctx, from, item);
      return result.ok ? { type: "haruspex:relay-taken", v: 1, ids: [id.value] }
        : error(isRefusal(result.reason) ? result.reason : "failed");
    } catch {
      return error();
    }
  }
  await stream.send(encodeWire(await receive()));
}

export function createShares(context: () => Promise<CoreContext>, inbox: PeerInbox,
  setState: (id: string, state: InboxEntryState, restore?: boolean) => Promise<InboxResult>,
  limitNotice: (limit: string) => void): PeerShares {
  return {
    async send(draft) {
      try {
        const ctx = await context();
        const now = ctx.clock.now();
        if (!draft || !Array.isArray(draft.recipients) || !draft.recipients.length ||
          !draft.payloadRef || typeof draft.payloadRef.url !== "string" || !draft.payloadRef.url.trim()) {
          return failure("invalid_share", "share requires recipients and a payload reference");
        }
        if (draft.expiresAt !== undefined && draft.expiresAt <= now) return failure("expired", "share has expired");
        const policy = defaultSharePolicy();
        policy.maxRecipients = Math.min(policy.maxRecipients, ctx.limits.shares);
        let count = 0;
        const result = await sendShare({
          recipients: [...draft.recipients], summary: draft.summary, open: [draft.payloadRef],
          expiresAt: draft.expiresAt as UnixMillis | undefined,
        }, ctx.key, RecordIdSchema.parse(ctx.ids.next("share")), policy, now, undefined, {
          appId: draft.appId,
          async resolveRecipients(selected) {
            const invalid = (kind: Exclude<ShareError["kind"], "store">) => ({ ok: false, error: { kind } } as const);
            const recipients = new Set<PeerKey>();
            for (const recipient of selected) {
              if (recipient?.kind === "friend") {
                const key = parsePeerKey(recipient.peer);
                if (!key.ok) return invalid("invalid-recipient");
                recipients.add(key.peer_key);
              } else if (recipient?.kind === "group") {
                // membership records do not carry the roster; expand only a locally owned group.
                const group = (await ctx.groups.read()).owned.find(({ body }) => body.groupId === recipient.group);
                if (!group?.body.members.length) return invalid("group-unavailable");
                for (const member of group.body.members) recipients.add(member);
              } else {
                return invalid("invalid-recipient");
              }
            }
            count = recipients.size;
            if (count > policy.maxRecipients) return invalid("too-many-recipients");
            for (const peer of recipients) {
              if (!await activeFriend(ctx, peer)) return invalid("not-friend");
            }
            return { ok: true, value: [...recipients].sort() };
          },
          prepareOffer: async () => ({ ok: false, error: { kind: "invalid-offer" } }),
        }, { deliver: (item, recipient) => deliverDirect(ctx, item, recipient) }, { requireDelivery: true });
        if (result.ok) {
          const { delivery } = result.value;
          if (delivery.failed.length) return deliveryFailure(delivery.failed[0].error.kind);
          if (delivery.deferred.length) return deliveryFailure("transport-unavailable");
          return result;
        }
        switch (result.error.kind) {
          case "not-friend": return failure("not_a_friend", "shares require active friends");
          case "group-unavailable": return failure("group_unavailable", "no local member roster for this group");
          case "expired": return failure("expired", "invalid share expiry");
          case "too-many-recipients": {
            const limit = checkLimit({ ...ctx.limits, shares: policy.maxRecipients }, "shares", count);
            if (limit) { limitNotice(limit.limit); return limit; }
            break;
          }
        }
        return failure("invalid_share", result.error.kind);
      } catch {
        return failure("failed", "could not prepare share");
      }
    },
    list({ app, unread, dismissed = false, limit } = {}) {
      return inbox.list({ kind: "share", app, limit, handled: dismissed || undefined,
        state: dismissed ? "dismissed" : unread === undefined ? ["unread", "read"] : unread ? "unread" : "read" });
    },
    markRead: id => setState(id, "read"),
    dismiss: id => setState(id, "dismissed"),
    restore: id => setState(id, "read", true),
  };
}
