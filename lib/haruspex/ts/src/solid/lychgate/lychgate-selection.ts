import { createSignal, type Accessor } from "solid-js";
import {
  LychgateTargetsSchema,
  lychgateKey,
  parseLychgateTarget,
  type LychgateDirectoryStore,
  type LychgateTarget,
} from "../../lychgate/client.js";

export interface LychgateSelection {
  targets: Accessor<LychgateTarget[]>;
  selected: Accessor<LychgateTarget | null>;
  error: Accessor<string | null>;
  loading: Accessor<boolean>;
  load(): Promise<void>;
  add(input: string): Promise<void>;
  select(target: LychgateTarget): void;
}
export function createLychgateSelection(deps: {
  store: LychgateDirectoryStore;
  initialLychgate?: string;
  onError(error: unknown): void;
}): LychgateSelection {
  const [targets, setTargets] = createSignal<LychgateTarget[]>([]);
  const [selected, setSelected] = createSignal<LychgateTarget | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [loading, setLoading] = createSignal(false);
  let ready = false;
  function report(error: unknown) {
    setError(error instanceof Error ? error.message : "lychgate selection failed");
    deps.onError(error);
  }
  async function load() {
    if (loading()) return;
    ready = false;
    setLoading(true);
    setError(null);
    try {
      const saved = LychgateTargetsSchema.parse(await deps.store.get());
      if (deps.initialLychgate) {
        const initial = parseLychgateTarget(deps.initialLychgate);
        if (!saved.some((target) => lychgateKey(target) === lychgateKey(initial))) saved.unshift(initial);
      }
      setTargets(saved);
      setSelected(saved[0] ?? null);
      ready = true;
    } catch (error) {
      report(error);
    } finally {
      setLoading(false);
    }
  }
  async function add(input: string) {
    if (loading()) return;
    setLoading(true);
    setError(null);
    try {
      if (!ready) throw new Error("load saved lychgates before changing connections");
      const target = parseLychgateTarget(input);
      const next = targets().some((existing) => lychgateKey(existing) === lychgateKey(target))
        ? targets()
        : [...targets(), target];
      await deps.store.set(next);
      setTargets(next);
      setSelected(target);
    } catch (error) {
      report(error);
    } finally {
      setLoading(false);
    }
  }
  function select(target: LychgateTarget) {
    if (targets().some((saved) => lychgateKey(saved) === lychgateKey(target))) {
      setError(null);
      setSelected(target);
    } else {
      report(new Error("lychgate is not in this directory"));
    }
  }
  return { targets, selected, error, loading, load, add, select };
}
