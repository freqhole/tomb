import type { JSX } from "solid-js";

export interface StageProps {
  ariaLabel: string;
  controls?: JSX.Element;
  children: JSX.Element;
}

export function Stage(props: StageProps) {
  return (
    <main style={{ "min-width": "0", "max-width": "100%" }}>
      {props.controls}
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
    <section style={{ flex: "0 0 min(100%, 24rem)", "min-width": "0", "max-width": "100%", "font-family": "var(--hx-font)", color: "var(--hx-text)" }}>
      <h2 style={{ margin: "0 0 var(--hx-space-2)", "font-family": "var(--hx-font)", "font-size": "var(--hx-type-body)", "font-weight": "700", color: "var(--hx-text-muted)" }}>{props.name}</h2>
      {props.children}
    </section>
  );
}
