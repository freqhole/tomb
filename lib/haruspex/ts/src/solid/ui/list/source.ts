// "end" is older or further down; "start" is newer or further up.
export type ListDirection = "start" | "end";
export type ListStatus = "idle" | "loading" | "error";

/*
 * where a list gets its items. the components read `items()` inside reactive scopes, so a source built on
 * solid signals is tracked; a framework-free source calls its subscribers after every change instead.
 *
 * a store-backed source over a cursor query will take `{ cursor, limit }` and get `{ items, next }` back,
 * appending `items` in the asked direction and keeping `next` (undefined at the edge) for the following call.
 */
export interface ListSource<T> {
  items(): readonly T[];
  hasMore(direction: ListDirection): boolean;
  loadMore(direction: ListDirection): Promise<void>;
  status(): ListStatus;
  total?(): number | undefined;
  subscribe?(listener: () => void): () => void;
}

export interface MemorySourceOptions {
  // how many items each loadMore("end") reveals; the first chunk is shown at once.
  chunk?: number;
}

export const DEFAULT_LIST_CHUNK = 50;

// serves an already loaded array in chunks. pass a function to follow an array that changes.
export function memorySource<T>(items: readonly T[] | (() => readonly T[]), options: MemorySourceOptions = {}): ListSource<T> {
  const all = typeof items === "function" ? items : () => items;
  const chunk = Math.max(1, options.chunk ?? DEFAULT_LIST_CHUNK);
  const listeners = new Set<() => void>();
  let shown = chunk;
  return {
    items: () => {
      const list = all();
      return list.length <= shown ? list : list.slice(0, shown);
    },
    hasMore: direction => direction === "end" && all().length > shown,
    loadMore: async direction => {
      if (direction !== "end" || all().length <= shown) return;
      shown += chunk;
      for (const listener of listeners) listener();
    },
    status: () => "idle",
    total: () => all().length,
    subscribe: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
