import { children as resolveChildren, createUniqueId, For, type JSX } from "solid-js";
import { joinClasses } from "../join-classes.js";

export interface OutboxGroupClasses {
  root?: string;
  status?: string;
  label?: string;
  count?: string;
  list?: string;
  item?: string;
}

export interface OutboxGroupProps {
  label: string;
  count: number;
  children?: JSX.Element;
  class?: string;
  classes?: OutboxGroupClasses;
}

export function OutboxGroup(props: OutboxGroupProps) {
  const id = createUniqueId();
  const items = resolveChildren(() => props.children);
  return (
    <section class={joinClasses("hx-outbox-group", props.classes?.root, props.class)} aria-labelledby={`${id}-status`}>
      <p id={`${id}-status`} class={joinClasses("hx-outbox-group__status", props.classes?.status)}>
        <svg class="hx-outbox-group__glyph" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
          <path d="M3 8.5l3.2 3L13 4.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
        <span class={props.classes?.label}>{props.label}</span>
        <span class={joinClasses("hx-outbox-group__count", props.classes?.count)}>({props.count})</span>
      </p>
      <ul class={joinClasses("hx-outbox-group__list", props.classes?.list)}>
        <For each={items.toArray()}>{child => <li class={props.classes?.item}>{child}</li>}</For>
      </ul>
    </section>
  );
}
