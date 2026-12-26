import { createEffect, createMemo, createSignal, onCleanup, untrack, type Accessor } from "solid-js";
import type { ListDirection, ListSource } from "./source.js";

// reads a source reactively and asks it for more at most once per loaded count, until a retry.
export function trackSource<T>(source: Accessor<ListSource<T>>) {
  const [version, bump] = createSignal(undefined, { equals: false });
  const [failed, setFailed] = createSignal(false);
  createEffect(() => {
    const unsubscribe = source().subscribe?.(bump);
    onCleanup(() => unsubscribe?.());
  });
  const items = createMemo(() => {
    version();
    return source().items();
  });
  const status = createMemo(() => {
    version();
    return source().status();
  });
  const hasMore = (direction: ListDirection) => {
    version();
    return source().hasMore(direction);
  };

  let pending = false;
  let requestedAt: number | undefined;
  const load = (direction: ListDirection) => untrack(() => {
    const count = items().length;
    if (pending || failed() || requestedAt === count) return;
    pending = true;
    requestedAt = count;
    source().loadMore(direction).then(
      () => undefined,
      () => setFailed(true),
    ).finally(() => {
      pending = false;
      bump();
    });
  });
  const retry = (direction: ListDirection) => {
    setFailed(false);
    requestedAt = undefined;
    load(direction);
  };
  return { items, status, hasMore, failed, load, retry };
}
