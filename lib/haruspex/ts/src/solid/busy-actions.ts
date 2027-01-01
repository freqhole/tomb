// headless "one action at a time per kind" tracking for admin lists: which
// row each kind of action is running on, with a shared error hook. a view
// shows a spinner for `busy("delete") === row.id` and calls `run` for the
// click; this owns the try/finally and the error reporting.

import { createSignal, type Accessor } from "solid-js";

export interface BusyActionsOptions {
  /** called when an action fails, with the label it was run under. */
  onError?(label: string, error: unknown): void;
}

export interface BusyActions<Kind extends string> {
  /** the key an action of this kind is running on, or null. */
  busy(kind: Kind): string | null;
  /** run `task` as `kind` on `key`; resolves to its result, or undefined if
   *  it failed (after `onError`). `onSuccess` runs before the busy flag
   *  clears, so a refresh it starts is covered by the same spinner. */
  run<T>(
    kind: Kind,
    key: string,
    label: string,
    task: () => Promise<T>,
    onSuccess?: (result: T) => void | Promise<void>,
  ): Promise<T | undefined>;
}

export function createBusyActions<Kind extends string>(
  options: BusyActionsOptions = {},
): BusyActions<Kind> {
  const [running, setRunning] = createSignal<Partial<Record<Kind, string>>>({});
  const set = (kind: Kind, key: string | null) =>
    setRunning((current) => {
      const next = { ...current };
      if (key === null) delete next[kind];
      else next[kind] = key;
      return next;
    });

  return {
    busy: (kind) => running()[kind] ?? null,
    async run(kind, key, label, task, onSuccess) {
      set(kind, key);
      try {
        const result = await task();
        await onSuccess?.(result);
        return result;
      } catch (error) {
        options.onError?.(label, error);
        return undefined;
      } finally {
        set(kind, null);
      }
    },
  };
}

export type { Accessor };
