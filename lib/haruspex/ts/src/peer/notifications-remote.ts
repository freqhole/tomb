import { z } from "zod";
import type {
  InboxEntry, InboxListOptions, InboxListSource, InboxResult, PeerEvent, PeerInbox, PeerNotifications,
} from "../inbox/read-model/contracts.js";
import { notificationPolicy } from "../inbox/read-model/schema.js";
import type { LimitReached } from "../social/core/limits.js";
import type { BridgeReply, Channel } from "./ports.js";
import {
  inboxActionResultSchema, inboxCursorSchema, inboxPageSchema, notificationSchema, peerEventSchema, sendShareOutputSchema,
  undoTokenSchema,
} from "./schema.js";
import type { PeerShares } from "./shares.js";

const shareFailure = z.enum(["expired", "failed", "group_unavailable", "invalid_share", "not_a_friend", "unreachable"]);

function source(
  read: (after: z.infer<typeof inboxCursorSchema> | undefined) => Promise<z.infer<typeof inboxPageSchema>>,
  watch: PeerInbox["subscribe"],
): InboxListSource {
  let rows: readonly InboxEntry[] = [];
  let total: number | undefined;
  let next: z.infer<typeof inboxCursorSchema> | null = null;
  let pages = 1;
  let status: ReturnType<InboxListSource["status"]> = "loading";
  let revision = 0;
  let pending: Promise<void> | undefined;
  let stop: (() => void) | undefined;
  const listeners = new Set<() => void>();
  const emit = () => { for (const listener of [...listeners]) listener(); };

  function load(append: boolean) {
    const current = ++revision;
    status = "loading";
    pending = (async () => {
      try {
        let result = await read(append ? next ?? undefined : undefined);
        const items = append ? [...rows, ...result.items] : [...result.items];
        for (let i = 1; !append && i < pages && result.next && current === revision; i++) {
          result = await read(result.next);
          items.push(...result.items);
        }
        if (current !== revision) return;
        if (append) pages++;
        rows = items;
        total = result.total;
        next = result.next;
        status = "idle";
      } catch {
        if (current !== revision) return;
        status = "error";
      }
      pending = undefined;
      emit();
    })();
    emit();
    return pending;
  }
  void load(false);
  return {
    items: () => rows, total: () => total, status: () => status,
    hasMore: (direction) => direction === "end" && (total === undefined || next !== null),
    async loadMore(direction) {
      if (direction === "start") return;
      if (pending) return pending;
      if (total === undefined || next) await load(next !== null);
    },
    subscribe(listener) {
      const safe = () => { try { listener(); } catch { /* observation does not change the list */ } };
      listeners.add(safe);
      if (!stop) {
        stop = watch(() => { void load(false); });
        void load(false);
      }
      return () => {
        listeners.delete(safe);
        if (!listeners.size) { stop?.(); stop = undefined; }
      };
    },
  };
}

export function createRemoteNotifications(channel: Channel,
  limitReached: (error: Extract<BridgeReply, { ok: false }>["error"]) => LimitReached | undefined): {
  inbox: PeerInbox; notifications: PeerNotifications; shares: PeerShares;
  subscribeEvents(listener: (value: PeerEvent) => void): () => void;
} {
  async function read(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const reply = await channel.call({ method, params });
    if (!reply.ok) throw new Error(`${method} failed: ${reply.error.code}: ${reply.error.message}`);
    return reply.value;
  }
  async function command(method: string, params: Record<string, unknown>): Promise<InboxResult> {
    try {
      const reply = await channel.call({ method, params });
      return reply.ok
        ? { ok: true, ...inboxActionResultSchema.parse(reply.value) }
        : { ok: false, reason: reply.error.code, detail: reply.error.message };
    } catch (error) {
      return { ok: false, reason: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
  }
  const subscribeEvents = (listener: (value: PeerEvent) => void) => channel.onEvent((incoming) => {
    const parsed = peerEventSchema.safeParse(incoming);
    if (parsed.success) listener(parsed.data);
  });
  const list = (method: string, { limit, ...filter }: InboxListOptions | Parameters<PeerShares["list"]>[0] = {}) => {
    const size = limit !== undefined && Number.isSafeInteger(limit) ? Math.max(1, Math.min(limit, 500)) : 50;
    return source(async (after) => inboxPageSchema.parse(await read(method, {
      ...filter, limit: size, ...(after ? { after } : {}),
    })), inbox.subscribe);
  };
  const inbox: PeerInbox = {
    list: (filter) => list("inbox_list", filter),
    subscribe: (listener) => channel.onEvent(({ type }) => { if (type === "changed") listener(); }),
    act: (id, action) => command("inbox_act", { id, action }),
    setState: (id, state) => command("inbox_set_state", { id, state }),
    async dismissAll(filter = {}) {
      const { token, undoMs } = undoTokenSchema.parse(await read("inbox_dismiss_all", { filter }));
      return { undoMs, undo: () => command("inbox_undo", { token }) };
    },
  };
  return {
    inbox, subscribeEvents,
    shares: {
      list: (filter) => list("shares_list", filter),
      markRead: (id) => command("shares_mark_read", { id }),
      dismiss: (id) => command("shares_dismiss", { id }),
      restore: (id) => command("shares_restore", { id }),
      async send(draft) {
        try {
          const reply = await channel.call({ method: "shares_send", params: { draft } });
          if (reply.ok) {
            const parsed = sendShareOutputSchema.safeParse(reply.value);
            return parsed.success ? { ok: true, value: parsed.data }
              : { ok: false, reason: "failed", detail: "unexpected share delivery reply" };
          }
          const reason = shareFailure.safeParse(reply.error.code);
          return limitReached(reply.error)
            ?? { ok: false, reason: reason.success ? reason.data : "failed", detail: reply.error.message };
        } catch (error) {
          return { ok: false, reason: "failed", detail: error instanceof Error ? error.message : String(error) };
        }
      },
    },
    notifications: {
      async list(filter) {
        const items = z.array(notificationSchema).parse(await read("notifications_list"));
        return filter ? items.filter(filter) : items;
      },
      subscribe: (listener, filter) => subscribeEvents((value) => {
        if (value.type === "notification" && (!filter || filter(value.notification))) listener(value.notification);
      }),
      markRead: (entryId) => command("notifications_mark_read", { entryId }),
      markAllRead: (filter = {}) => command("notifications_mark_all_read", { filter }),
      policy: async () => notificationPolicy.parse(await read("notifications_policy")),
      setPolicy: (policy) => command("notifications_set_policy", { policy }),
      setContext: (context) => command("notifications_set_context", { context }),
    },
  };
}
