import type { InboxEntry, InboxListSource } from "./contracts.js";

export function inboxSource(read: () => Promise<readonly InboxEntry[]>, watch: (listener: () => void) => () => void,
  limit = 50): InboxListSource {
  const page = Number.isSafeInteger(limit) ? Math.max(1, limit) : 50;
  let shown = page;
  let rows: readonly InboxEntry[] = [];
  let total: number | undefined;
  let state: ReturnType<InboxListSource["status"]> = "loading";
  let revision = 0;
  const listeners = new Set<() => void>();
  let stop: (() => void) | undefined;
  const emit = () => { for (const listener of [...listeners]) listener(); };
  const refresh = async () => {
    const current = ++revision;
    state = "loading";
    emit();
    try {
      const all = await read();
      if (current !== revision) return;
      rows = all.slice(0, shown);
      total = all.length;
      state = "idle";
    } catch {
      if (current !== revision) return;
      state = "error";
    }
    emit();
  };
  void refresh();
  return {
    items: () => rows, total: () => total, status: () => state,
    hasMore: (direction) => direction === "end" && (total === undefined || rows.length < total),
    async loadMore(direction) {
      if (direction !== "end" || (total !== undefined && rows.length >= total)) return;
      if (total !== undefined) shown += page;
      await refresh();
    },
    subscribe(listener) {
      const subscription = () => { try { listener(); } catch { /* observation does not change the list */ } };
      listeners.add(subscription);
      if (!stop) {
        stop = watch(() => { void refresh(); });
        void refresh();
      }
      return () => {
        listeners.delete(subscription);
        if (!listeners.size) { stop?.(); stop = undefined; }
      };
    },
  };
}
