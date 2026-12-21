import { createMemo, createSignal, onCleanup } from "solid-js";
import { createAddPeerFlow } from "../../flows/add-peer/runner.js";
import type { AddPeerFlowDeps, AddPeerState } from "../../flows/add-peer/types.js";

/** reactive composition over the framework-free runner; the owner controls its lifetime. */
export function createAddPeer(deps: AddPeerFlowDeps) {
  const flow = createAddPeerFlow(deps);
  const [state, setState] = createSignal<AddPeerState>(flow.state());
  const unsubscribe = flow.subscribe(setState);
  onCleanup(() => {
    unsubscribe();
    flow.dispose();
  });
  return {
    state,
    dispatch: flow.dispatch,
    url: createMemo(() => {
      const value = state();
      return value.step === "url" ? value : undefined;
    }),
    testing: createMemo(() => {
      const value = state();
      return value.step === "testing" ? value : undefined;
    }),
    auth: createMemo(() => {
      const value = state();
      return value.step === "auth" ? value : undefined;
    }),
    complete: createMemo(() => {
      const value = state();
      return value.step === "complete" ? value : undefined;
    }),
  };
}
