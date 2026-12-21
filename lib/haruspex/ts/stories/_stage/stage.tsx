import { Show, type JSX } from "solid-js";
import { people, type CastName } from "../_data/cast";
import "./cast-frame.css";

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

interface FrameProps {
  cast?: CastName;
  name?: string;
  device?: "laptop" | "phone";
  children: JSX.Element;
}

export function CastFrame(props: FrameProps & { class?: string }) {
  const person = () => props.cast ? people[props.cast] : undefined;
  const tone = () => person()?.tone;
  return (
    <section class={props.class} classList={{ "sb-cast-frame": true, "sb-cast-frame--person": Boolean(person()) }}
      data-cast={props.cast} data-tone={tone()}
      style={tone() ? { "--sb-cast-accent": `var(--hx-avatar-${tone()})` } : undefined}>
      <h2 class="sb-cast-frame__heading">
        <Show when={person()}>{member => (
          <span class={`hx-avatar hx-avatar--${member().tone}`} aria-hidden="true">{member().initials}</span>
        )}</Show>
        {props.name ?? person()?.name}
        <Show when={props.device}>{device => <small class="sb-cast-frame__device">{device()}</small>}</Show>
      </h2>
      {props.children}
    </section>
  );
}

export function Pane(props: FrameProps) {
  return <CastFrame {...props} class="sb-stage-pane" />;
}
