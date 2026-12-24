import { Show, type JSX } from "solid-js";
import { joinClasses } from "../join-classes.js";

export interface CollapsibleSectionProps {
  heading: string;
  count: number;
  /** the parent keeps the state, so a list can remember it across rerenders. */
  open: boolean;
  onToggle: (open: boolean) => void;
  /** omit to render only the header, as a row inside a flat list. */
  children?: JSX.Element;
  tabIndex?: number;
  class?: string;
}

/** a header with a count that shows or hides what follows it. */
export function CollapsibleSection(props: CollapsibleSectionProps) {
  return (
    <div class={joinClasses("hx-collapsible", props.class)} data-open={props.open ? "" : undefined}>
      <button type="button" class="hx-collapsible__toggle" aria-expanded={props.open} tabIndex={props.tabIndex}
        onClick={() => props.onToggle(!props.open)}>
        <span class="hx-collapsible__chevron" aria-hidden="true" />
        <span class="hx-collapsible__heading">{props.heading}</span>
        <span class="hx-collapsible__count">({props.count})</span>
      </button>
      <Show when={props.open && props.children}>
        <div class="hx-collapsible__body">{props.children}</div>
      </Show>
    </div>
  );
}
