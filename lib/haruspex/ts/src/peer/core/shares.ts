import { canonicalText, parsePeerKey, type PeerKey } from "../../identity/index.js";
import { receiveDelivery, type InboxItemDelivery, type InsertResult } from "../../inbox/model.js";
import type { InboxEntryState, InboxResult, PeerInbox } from "../../inbox/read-model/contracts.js";
import { defaultSharePolicy, sendShare, type ShareError } from "../../inbox/share.js";
import { checkLimit } from "../../social/core/limits.js";
import { RecordIdSchema, type UnixMillis } from "../../social/core/primitives.js";
import { liveEdge } from "../../social/friend/edge.js";
import type { PeerShares, ShareFailure } from "../shares.js";
import type { CoreContext } from "./context.js";
import { isFriend } from "./devices/directory.js";

const failure = (reason: Exclude<ShareFailure["reason"], "limit_reached">, detail: string) =>
  ({ ok: false, reason, detail } as const);

function sameKey(declared: PeerKey, known: PeerKey): boolean {
  const parsed = canonicalText(declared);
  return parsed.ok && parsed.text === known;
}

async function activeFriend(ctx: CoreContext, key: PeerKey): Promise<boolean> {
  return key !== ctx.key && isFriend(liveEdge(await ctx.readSender(key), key)?.status);
}

/** local intake for an already authenticated identity, not a peer message handler. */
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
            return { ok: true, value: [...recipients] };
          },
          prepareOffer: async () => ({ ok: false, error: { kind: "invalid-offer" } }),
        }, { deliver: async () => ({ ok: false, error: { kind: "unsupported-feature" } }) });
        if (result.ok) return failure("unreachable", "direct share delivery is not negotiated; relay-held shares require a sealed relay path");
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
