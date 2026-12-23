import type { BootstrapError, BootstrapState } from "../../../peer/bootstrap/bootstrap.js";
import type { FirstRunModel } from "./first-run.jsx";

/** screens the caller can navigate among without committing an identity. */
type EmptyModel =
  | { step: "welcome" | "choice" }
  | Extract<FirstRunModel, { step: "presence" | "name" }>;

/** busy and link screens belong to the flow, not the existing FirstRun component. */
export function firstRunModelFromBootstrap(
  state: BootstrapState,
  errorMessage: (error: BootstrapError) => string,
  empty: EmptyModel = { step: "choice" },
): FirstRunModel | undefined {
  switch (state.phase) {
    case "empty": return empty;
    case "failed": return { step: "error", message: errorMessage(state.error) };
    case "ready": return { step: "done" };
    default: return undefined;
  }
}
