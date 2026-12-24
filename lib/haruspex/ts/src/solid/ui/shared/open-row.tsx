import { createUniqueId, For, Show, type JSX } from "solid-js";
import type { PresentationCard } from "../../../panel/view-models/add-friend.js";
import { joinClasses } from "../join-classes.js";
import { HxPresentationCard } from "../presentation/index.js";

export interface OpenRowProps {
  card: PresentationCard & { initials?: string };
  /** the accessible name, usually "open {name}"; the secondary line and the chips describe it. */
  label: string;
  secondary?: string | null;
  chips?: readonly string[];
  /** trailing text such as a date; kept short. */
  meta?: JSX.Element;
  selected?: boolean;
  /** -1 when a list moves focus between rows itself. */
  tabIndex?: number;
  onSelect: () => void;
  class?: string;
}

/** one row that is a single click target opening a detail screen: avatar, name over one line, chips, meta, chevron. */
export function OpenRow(props: OpenRowProps) {
  const id = createUniqueId();
  // the name is the hidden label, which already holds the visible name; the shown row is the description.
  return (
    <button type="button" class={joinClasses("hx-open-row", props.class)} aria-describedby={id}
      aria-current={props.selected ? "true" : undefined} tabIndex={props.tabIndex} onClick={() => props.onSelect()}>
      <span class="hx-open-row__label">{props.label}</span>
      <span id={id} class="hx-open-row__shown" aria-hidden="true">
        <HxPresentationCard card={{ ...props.card, bio: props.secondary ?? "" }} class="hx-open-row__card" />
        <span class="hx-open-row__trail">
          <For each={props.chips ?? []}>{chip => <span class="hx-open-row__chip">{chip}</span>}</For>
          <Show when={props.meta}><span class="hx-open-row__meta">{props.meta}</span></Show>
        </span>
      </span>
      <svg class="hx-open-row__chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="m9 6 6 6-6 6" />
      </svg>
    </button>
  );
}

/** the list kit moves focus between rows; enter and space press the focused row's first button. */
export function activateRow(event: KeyboardEvent) {
  const row = event.target as HTMLElement;
  if ((event.key !== "Enter" && event.key !== " ") || !row.hasAttribute("data-index")) return;
  event.preventDefault();
  row.querySelector("button")?.click();
}
