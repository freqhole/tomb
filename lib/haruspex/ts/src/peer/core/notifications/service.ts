import type {
  InboxCounts, InboxEntry, InboxEntryState, InboxEntryStatus, InboxFilter, InboxResult, NotificationFilter,
  NotificationPolicy, NotificationSink, PeerEvent, PeerInbox, PeerNotifications,
} from "../../../inbox/read-model/contracts.js";
import { coalescedNotifications, notificationFor, notificationWindow } from "../../../inbox/read-model/notifications.js";
import { INBOX_STATES } from "../../../inbox/read-model/contracts.js";
import { notificationPolicy } from "../../../inbox/read-model/schema.js";
import { inboxSource } from "../../../inbox/read-model/source.js";
import { compareInboxIds } from "../../../inbox/state.js";
import { RecordIdSchema } from "../../../social/core/primitives.js";
import type { CoreContext } from "../context.js";
import { readInboxSources } from "./sources.js";
import type { PeerGroups } from "../../groups.js";
import type { PeerOutbox } from "../../outbox.js";
import type { Peer } from "../../api.js";
import type { PeerAccess } from "../../access.js";
import { latestVisible } from "../chat/records.js";
import { reading } from "../chat/send.js";

type InboxCommands = Pick<Peer, "respondToRequest" | "chat"> & { groups: PeerGroups; outbox: PeerOutbox; access: PeerAccess };
const OK = { ok: true } as const;
const failure = (reason: string): InboxResult => ({ ok: false, reason });
const handled = (state: InboxEntryState) => state !== "unread" && state !== "read";
const UNDO_MS = 5000;

function includes<T>(filter: T | readonly T[] | undefined, value: T | undefined): boolean {
  return filter === undefined || (Array.isArray(filter) ? filter.length === 0 || filter.includes(value) : filter === value);
}

function matches(row: InboxEntry, { kind, app, state, handled: done }: InboxFilter): boolean {
  return includes(kind, row.kind) && includes(app, row.app) && includes(state, row.state) &&
    (done === undefined || handled(row.state) === done);
}

function listen<T>(listeners: Set<(value: T) => void>, handler: (value: T) => void) {
  const subscription = (value: T) => {
    try { handler(value); } catch { /* host observers cannot interrupt peer work */ }
  };
  listeners.add(subscription);
  return () => { listeners.delete(subscription); };
}

export interface NotifyOptions {
  readonly notify?: NotificationSink;
  readonly notifyPolicy?: NotificationPolicy;
}

export function createInboxService(context: () => Promise<CoreContext>, commands: () => InboxCommands, options: NotifyOptions,
  live: () => readonly InboxEntry[] = () => []) {
  const changes = new Set<() => void>();
  const events = new Set<(event: PeerEvent) => void>();
  const ephemeral = new Map<string, InboxEntry>();
  const seen = new Set<string>();
  const deliver = notificationWindow();
  const deliverSound = notificationWindow();
  let pending: Promise<void> | undefined;
  let dirty = false;

  const emit = (event: PeerEvent) => { for (const listener of [...events]) listener(event); };
  const policy = (ctx: CoreContext) => ctx.notificationPolicy ?? options.notifyPolicy ?? {};
  const read = async (ctx: CoreContext) => {
    const source = [...await readInboxSources(ctx), ...live(), ...ephemeral.values()];
    const states = await ctx.syncStore.inboxStates();
    return source.map((row) => {
      const saved = states.get(row.id);
      const restoredShare = row.kind === "share" && row.state === "dismissed" && saved && !handled(saved.state);
      if (!saved || (handled(row.state) && saved.state !== "dismissed" && !restoredShare)) {
        return { row: handled(row.state) ? { ...row, actions: [] } : row, stamp: saved?.stamp };
      }
      const { stamp, state, resolution } = saved;
      return { row: { ...row, state, resolution, actions: handled(state) ? [] : row.actions }, stamp };
    }).sort((a, b) => b.row.createdAt - a.row.createdAt || compareInboxIds(a.row.id, b.row.id));
  };
  const find = async (ctx: CoreContext, id: string) => (await read(ctx)).find(({ row }) => row.id === id)?.row;
  const write = async (ctx: CoreContext, input: Parameters<CoreContext["syncStore"]["writeInboxStates"]>[0]) => {
    const records = await ctx.syncStore.writeInboxStates(input);
    if (records.length) {
      if (ctx.sync) ctx.track(ctx.sync.push(records));
      ctx.options.onChange?.();
    }
    return records;
  };
  const status = (ctx: CoreContext, state: InboxEntryState): InboxEntryStatus =>
    handled(state) ? { state, resolution: { how: state, at: ctx.clock.now() } } : { state };

  function clearChatNotices(thread: string): boolean {
    let changed = false;
    for (const [id, row] of ephemeral) {
      if (row.kind === "chat-message" && row.target.id === thread) changed = ephemeral.delete(id) || changed;
    }
    return changed;
  }

  async function setState(id: string, state: InboxEntryState, shareOnly = false, restore = false): Promise<InboxResult> {
    if (!INBOX_STATES.includes(state)) return failure("invalid_state");
    try {
      const ctx = await context();
      const row = await find(ctx, id);
      if (!row || (shareOnly && row.kind !== "share")) return failure("not_found");
      if (restore ? row.state !== "dismissed" :
        handled(row.state) && state !== "dismissed" && state !== row.state) return failure("invalid_state");
      if (row.state !== state) await write(ctx, [{ id, status: status(ctx, state) }]);
      return OK;
    } catch { return failure("failed"); }
  }

  const inbox: PeerInbox = {
    list(filter = {}) {
      return inboxSource(async () => (await read(await context())).map(({ row }) => row).filter((row) => matches(row, filter)),
        inbox.subscribe, filter.limit);
    },
    subscribe: (listener) => listen(changes, listener),
    setState: (id, state) => setState(id, state),
    async act(id, action) {
      try {
        const ctx = await context();
        const row = await find(ctx, id);
        if (!row) return failure("not_found");
        if (handled(row.state) || !row.actions.some(({ id }) => id === action)) return failure("invalid_action");
        const source = row.target.id;
        if (row.kind === "friend-request" && (action === "accept" || action === "decline" || action === "ignore")) {
          return commands().respondToRequest(source, action);
        }
        if (row.kind === "knock" && (action === "accept" || action === "decline" || action === "ignore")) {
          return commands().access.respondToKnock(source, action === "decline" ? "deny" : action);
        }
        if (row.kind === "request-failed" && action === "retry") {
          const result = await commands().outbox.retry(source);
          return result.ok ? OK : result;
        }
        if (id.startsWith("group-invite:") && (action === "accept" || action === "decline")) {
          return commands().groups.respondToInvite(source, action);
        }
        if (id.startsWith("item:")) {
          const key = RecordIdSchema.parse(source);
          const item = await ctx.inbox.get(key);
          if (!item.ok) return failure(item.error.kind);
          if (!item.value) return failure("not_found");
          if (action === "open") {
            const result = await setState(id, "read");
            if (!result.ok) return result;
            return { ok: true, open: item.value.open };
          }
          if (action === "dismiss") {
            if (row.kind === "share") return setState(id, "dismissed", true);
            const updated = await ctx.inbox.setState(key, item.value.rev, "dismissed", ctx.clock.now());
            if (!updated.ok) return failure(updated.error.kind);
            await write(ctx, [{ id, status: status(ctx, "dismissed") }]);
            return OK;
          }
        }
        return failure("invalid_action");
      } catch { return failure("failed"); }
    },
    async dismissAll(filter = {}) {
      const ctx = await context();
      const affected = (await read(ctx)).filter(({ row }) => row.state !== "dismissed" && matches(row, filter));
      const before = new Map(affected.map(({ row: { id, state, resolution } }) => [id, { state, resolution }]));
      const records = await write(ctx, affected.map(({ row: { id } }) => ({ id, status: status(ctx, "dismissed") })));
      const until = ctx.clock.now() + UNDO_MS;
      let used = false;
      return {
        undoMs: UNDO_MS,
        async undo() {
          if (used || ctx.clock.now() >= until || ctx !== await context()) return failure("undo_expired");
          used = true;
          try {
            await write(ctx, records.map(({ record }) => ({
              id: record.id, status: before.get(record.id)!, expected: record.hlc,
            })));
            return OK;
          } catch { return failure("failed"); }
        },
      };
    },
  };

  const notifications: PeerNotifications = {
    async list(filter = () => true) {
      const ctx = await context();
      return coalescedNotifications((await read(ctx)).map(({ row }) => row), policy(ctx), ctx.clock.now()).filter(filter);
    },
    subscribe: (listener, filter?: NotificationFilter) => listen(events, (event) => {
      if (event.type === "notification" && (!filter || filter(event.notification))) listener(event.notification);
    }),
    markRead: (id) => setState(id, "read"),
    async markAllRead(filter = {}) {
      try {
        const ctx = await context();
        const unread = (await read(ctx)).filter(({ row }) => row.state === "unread" && matches(row, filter));
        await write(ctx, unread.map(({ row: { id } }) => ({ id, status: status(ctx, "read") })));
        return OK;
      } catch {
        return failure("failed");
      }
    },
    async policy() { return structuredClone(policy(await context())); },
    async setPolicy(input) {
      const result = notificationPolicy.safeParse(input);
      if (!result.success) return failure("invalid_policy");
      try {
        const ctx = await context();
        await ctx.writeSyncFields("peer_settings", { notification_policy: result.data });
        return OK;
      } catch { return failure("failed"); }
    },
    async setContext(viewing) {
      const ctx = await context();
      return ctx.withNotificationContext(async () => {
        ctx.notificationContext = { ...viewing };
        if (viewing.focused && viewing.thread) {
          const thread = viewing.thread;
          const message = await reading(ctx.store, (tx) => latestVisible(tx, thread));
          if (message) {
            const result = await commands().chat.markRead(thread, { at: message.sentAt, id: message.id });
            if (!result.ok) throw new Error(result.detail);
          }
          if (clearChatNotices(thread)) ctx.options.onChange?.();
        }
        return OK;
      });
    },
  };

  return {
    inbox, notifications, clearChatNotices,
    setShareState: (id: string, state: InboxEntryState, restore = false) => setState(id, state, true, restore),
    subscribeEvents: (listener: (event: PeerEvent) => void) => listen(events, listener),
    async initialize(ctx: CoreContext) {
      ephemeral.clear();
      seen.clear();
      for (const { row } of await read(ctx)) seen.add(row.id);
    },
    add(row: InboxEntry, ctx: CoreContext) {
      if (!ephemeral.has(row.id)) ephemeral.set(row.id, row);
      while (ephemeral.size > ctx.limits.inboxItems) ephemeral.delete(ephemeral.keys().next().value!);
      ctx.options.onChange?.();
    },
    sound(row: InboxEntry, ctx: CoreContext) {
      const now = ctx.clock.now();
      const notification = notificationFor(row, policy(ctx), now);
      if (notification && deliverSound(notification, now)) emit({ type: "chat.sound", notification });
    },
    changed(ctx: CoreContext) {
      dirty = true;
      if (pending) return;
      pending = Promise.resolve().then(async () => {
        while (dirty) {
          dirty = false;
          // do not let a broken optional source turn every peer change into another finding.
          const rows = await read(ctx).catch(() => []);
          for (const { row } of rows.slice().reverse()) {
            if (row.kind === "chat-message" && !ephemeral.has(row.id)) continue;
            if (seen.has(row.id)) continue;
            seen.add(row.id);
            emit({ type: "inbox.entry", entry: row });
            const now = ctx.clock.now();
            const notification = notificationFor(row, policy(ctx), now);
            if (!notification || !deliver(notification, now)) continue;
            try { options.notify?.(notification); } catch { /* the sink cannot interrupt peer work */ }
            emit({ type: "notification", notification });
          }
          // keep recently disappeared ids for retries or transport replays; do not grow with peer lifetime.
          const limit = Math.max(rows.length + ctx.limits.inboxItems, ctx.limits.inboxItems * 2);
          const live = new Set(rows.map(({ row }) => row.id));
          for (const id of seen) {
            if (seen.size <= limit) break;
            if (!live.has(id)) seen.delete(id);
          }
          for (const listener of [...changes]) listener();
        }
      }).finally(() => {
        pending = undefined;
        if (dirty) this.changed(ctx);
      });
      ctx.track(pending);
    },
    async counts(ctx: CoreContext) {
      const byKind: Partial<Record<InboxEntry["kind"], { unread: number; actionable: number }>> = {};
      let unread = 0, actionable = 0;
      const shares = { unread: 0, total: 0 };
      for (const { row } of await read(ctx)) {
        const count = byKind[row.kind] ??= { unread: 0, actionable: 0 };
        if (row.kind === "share" && !handled(row.state)) {
          shares.total++;
          if (row.state === "unread") shares.unread++;
        }
        if (row.state === "unread") { count.unread++; unread++; }
        if (!handled(row.state) && row.actions.some(({ role }) => role === "primary")) { count.actionable++; actionable++; }
      }
      return { inbox: { unread, actionable, byKind } satisfies InboxCounts, shares };
    },
  };
}
