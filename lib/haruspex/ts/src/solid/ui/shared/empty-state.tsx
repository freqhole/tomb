import { Show, type JSX } from "solid-js";
import { joinClasses } from "../join-classes.js";

export interface EmptyStateClasses {
  root?: string;
  title?: string;
  detail?: string;
}

export interface EmptyStateProps {
  title: string;
  detail?: string;
  /** a call to action under the copy, e.g. "add friend". */
  action?: JSX.Element;
  class?: string;
  classes?: EmptyStateClasses;
}

export function EmptyState(props: EmptyStateProps) {
  return (
    <div class={joinClasses("hx-empty-state", props.classes?.root, props.class)}>
      <p class={joinClasses("hx-empty-state__title", props.classes?.title)}>{props.title}</p>
      <Show when={props.detail}>
        <p class={joinClasses("hx-empty-state__detail", props.classes?.detail)}>{props.detail}</p>
      </Show>
      <Show when={props.action}><div class="hx-empty-state__action">{props.action}</div></Show>
    </div>
  );
}
