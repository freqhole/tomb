import type { BootstrapError, BootstrapState } from "../../../peer/bootstrap/bootstrap.js";
import type { RemotePeer } from "../../../peer/remote.js";
import type { FirstRunModel } from "./first-run.jsx";

type BootstrapModelState = BootstrapState | { readonly phase: "ready"; readonly peer: RemotePeer };

/** screens the caller can navigate among without committing an identity. */
type EmptyModel =
  | { step: "welcome" | "choice" }
  | Extract<FirstRunModel, { step: "presence" | "name" }>;

/** offer details belong to the link component; the existing first-run component handles busy states. */
export function firstRunModelFromBootstrap(
  state: BootstrapModelState,
  errorMessage: (error: BootstrapError) => string,
  empty: EmptyModel = { step: "choice" },
): FirstRunModel | undefined {
  switch (state.phase) {
    case "empty": return empty;
    case "checking": return { step: "checking" };
    case "creating": return { step: "creating" };
    case "failed": return { step: "error", message: errorMessage(state.error) };
    case "ready": return { step: "done" };
    case "linking": return undefined;
  }
}
