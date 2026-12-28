import { z } from "zod";
import { MESSAGE_KEYS, type MessageKey } from "../i18n/generated.js";
import { peerKeyInput } from "../identity/foundation/schema.js";
import {
  INBOX_STATES, type InboxEntry, type InboxKind, type InboxListOptions, type InboxListSource, type InboxMessage,
  type InboxResult, type PeerEvent, type PeerInbox, type PeerNotifications,
} from "../inbox/read-model/contracts.js";
import { notificationPolicy } from "../inbox/read-model/schema.js";
import type { LimitReached } from "../social/core/limits.js";
import { ACCENT_TONES } from "../state/accent-color.js";
import type { BridgeReply, Channel } from "./ports.js";
import type { PeerShares } from "./shares.js";

const kind = z.union([
  z.enum([
    "friend-request", "request-outcome", "request-failed", "group-invite", "share", "knock",
    "knock-outcome", "app-consent", "admin-event", "security", "device-link", "system", "chat-message",
  ]),
  z.custom<Extract<InboxKind, `app:${string}/${string}`>>((value) => typeof value === "string" && /^app:[^/]+\/.+$/.test(value)),
]);
const messageKeys: ReadonlySet<unknown> = new Set(MESSAGE_KEYS);
const message = z.union([
  z.object({ key: z.literal("inbox-summary-share"), values: z.object({ title: z.union([z.string(), z.number()]) }) }),
  z.object({ key: z.literal("inbox-notification-chat-preview"), values: z.object({ text: z.union([z.string(), z.number()]) }) }),
  z.object({ key: z.literal("policy-update-required-detail"), values: z.object({ version: z.union([z.string(), z.number()]) }) }),
  z.object({
    key: z.custom<Exclude<InboxMessage["key"], "inbox-summary-share" | "inbox-notification-chat-preview" | "policy-update-required-detail">>((value) =>
      typeof value === "string" && value !== "inbox-summary-share" && value !== "inbox-notification-chat-preview" && messageKeys.has(value) &&
      /^inbox-(summary|notification)-/.test(value)),
  }).transform(({ key }) => ({ key }) as InboxMessage),
]);
const person = z.object({
  id: z.string().transform((id, ctx) => {
    const parsed = peerKeyInput.safeParse(id);
    if (parsed.success) return parsed.data;
    ctx.addIssue({ code: "custom", message: "invalid peer key" });
    return z.NEVER;
  }),
  name: z.string(), initials: z.string(), description: z.string(),
  tone: z.enum(ACCENT_TONES),
});
const target = z.object({ kind, id: z.string() });
const timestamp = z.int().nonnegative();
const entry = z.object({
  id: z.string(), kind, app: z.string().optional(), from: person.optional(), summary: message,
  createdAt: timestamp, state: z.enum(INBOX_STATES),
  resolution: z.object({ how: z.string(), at: timestamp }).optional(),
  actions: z.array(z.object({
    id: z.string(), label: z.custom<MessageKey>((value) => messageKeys.has(value)),
    role: z.enum(["primary", "secondary", "destructive"]),
  })),
  target,
});
const notification = z.object({
  id: z.string(), entryId: z.string(), kind, urgency: z.enum(["info", "normal", "alert"]),
  app: z.string().optional(), actor: person.optional(), title: message, body: message,
  groupKey: z.string(), createdAt: timestamp, target,
});
const event = z.discriminatedUnion("type", [
  z.object({ type: z.literal("inbox.entry"), entry }),
  z.object({ type: z.literal("notification"), notification }),
  z.object({ type: z.literal("chat.sound"), notification }),
]);
const cursor = z.object({ id: z.string(), at: timestamp });
const page = z.object({ items: z.array(entry), total: z.int().nonnegative(), next: cursor.nullable() });
const counts = z.object({ unread: z.int().nonnegative(), actionable: z.int().nonnegative() });
export const wireInboxCounts = counts.extend({ byKind: z.record(z.string(), counts) });
export const wireShareCounts = z.object({ total: z.int().nonnegative(), unread: z.int().nonnegative() });
const shareFailure = z.enum(["expired", "failed", "group_unavailable", "invalid_share", "not_a_friend", "unreachable"]);
const actionResult = z.object({ open: z.array(z.object({ target: z.enum(["app", "web"]), url: z.string() })).optional() });
const undo = z.object({ token: z.string().min(1), undoMs: z.int().nonnegative() });

function source(
  read: (after: z.infer<typeof cursor> | undefined) => Promise<z.infer<typeof page>>,
  watch: PeerInbox["subscribe"],
): InboxListSource {
  let rows: readonly InboxEntry[] = [];
  let total: number | undefined;
  let next: z.infer<typeof cursor> | null = null;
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
        ? { ok: true, ...actionResult.parse(reply.value) }
        : { ok: false, reason: reply.error.code, detail: reply.error.message };
    } catch (error) {
      return { ok: false, reason: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
  }
  const subscribeEvents = (listener: (value: PeerEvent) => void) => channel.onEvent((incoming) => {
    const parsed = event.safeParse(incoming);
    if (parsed.success) listener(parsed.data);
  });
  const list = (method: string, { limit, ...filter }: InboxListOptions | Parameters<PeerShares["list"]>[0] = {}) => {
    const size = limit !== undefined && Number.isSafeInteger(limit) ? Math.max(1, Math.min(limit, 500)) : 50;
    return source(async (after) => page.parse(await read(method, {
      ...filter, limit: size, ...(after ? { after } : {}),
    })), inbox.subscribe);
  };
  const inbox: PeerInbox = {
    list: (filter) => list("inbox_list", filter),
    subscribe: (listener) => channel.onEvent(({ type }) => { if (type === "changed") listener(); }),
    act: (id, action) => command("inbox_act", { id, action }),
    setState: (id, state) => command("inbox_set_state", { id, state }),
    async dismissAll(filter = {}) {
      const { token, undoMs } = undo.parse(await read("inbox_dismiss_all", { filter }));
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
          if (reply.ok) return { ok: false, reason: "failed", detail: "unexpected share delivery reply" };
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
        const items = z.array(notification).parse(await read("notifications_list"));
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
