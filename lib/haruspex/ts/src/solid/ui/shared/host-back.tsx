import { createContext, createEffect, onCleanup, useContext } from "solid-js";

/** one nested back step: the host's back button shows its label and runs it first. */
export interface HostBackStep {
  label: string;
  run: () => void;
}

interface HostBackRegistry {
  push: (step: HostBackStep) => () => void;
}

const HostBackContext = createContext<HostBackRegistry>();

export const HostBackProvider = HostBackContext.Provider;

/**
 * hands a nested back step to the host's back button while `active` is true, so a screen
 * inside a host never shows a second back button. returns whether a host owns the button.
 */
export function useHostBack(active: () => boolean, step: () => HostBackStep): boolean {
  const host = useContext(HostBackContext);
  if (host) {
    createEffect(() => {
      if (!active()) return;
      onCleanup(host.push(step()));
    });
  }
  return !!host;
}
