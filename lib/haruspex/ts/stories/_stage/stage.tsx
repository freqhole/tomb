import type { JSX } from "solid-js";

export interface StageProps {
  ariaLabel: string;
  children: JSX.Element;
}

export function Stage(props: StageProps) {
  return (
    <main style={{ "min-width": "0", "max-width": "100%" }}>
      <div role="region" aria-label={props.ariaLabel} tabIndex={0} style={{ display: "flex", "flex-wrap": "wrap", "align-items": "flex-start", gap: "var(--hx-space-6)", "overflow-x": "auto" }}>
        {props.children}
      </div>
    </main>
  );
}

export interface PaneProps {
  name: string;
  children: JSX.Element;
}

export function Pane(props: PaneProps) {
  return (
    <section style={{ flex: "0 0 min(100%, 24rem)", "min-width": "0", "max-width": "100%" }}>
      <h2>{props.name}</h2>
      {props.children}
    </section>
  );
}
