import { createSignal, type Accessor } from "solid-js";
import {
  HubTargetsSchema,
  hubKey,
  parseHubTarget,
  type HubDirectoryStore,
  type HubTarget,
} from "../../hub/client.js";

export interface HubSelection {
  targets: Accessor<HubTarget[]>;
  selected: Accessor<HubTarget | null>;
  error: Accessor<string | null>;
  loading: Accessor<boolean>;
  load(): Promise<void>;
  add(input: string): Promise<void>;
  select(target: HubTarget): void;
}
export function createHubSelection(deps: {
  store: HubDirectoryStore;
  initialHub?: string;
  onError(error: unknown): void;
}): HubSelection {
  const [targets, setTargets] = createSignal<HubTarget[]>([]);
  const [selected, setSelected] = createSignal<HubTarget | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [loading, setLoading] = createSignal(false);
  let ready = false;
  function report(error: unknown) {
    setError(error instanceof Error ? error.message : "hub selection failed");
    deps.onError(error);
  }
  async function load() {
    if (loading()) return;
    ready = false;
    setLoading(true);
    setError(null);
    try {
      const saved = HubTargetsSchema.parse(await deps.store.get());
      if (deps.initialHub) {
        const initial = parseHubTarget(deps.initialHub);
        if (!saved.some((target) => hubKey(target) === hubKey(initial))) saved.unshift(initial);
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
      if (!ready) throw new Error("load saved hubs before changing connections");
      const target = parseHubTarget(input);
      const next = targets().some((existing) => hubKey(existing) === hubKey(target))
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
  function select(target: HubTarget) {
    if (targets().some((saved) => hubKey(saved) === hubKey(target))) {
      setError(null);
      setSelected(target);
    } else {
      report(new Error("hub is not in this directory"));
    }
  }
  return { targets, selected, error, loading, load, add, select };
}
