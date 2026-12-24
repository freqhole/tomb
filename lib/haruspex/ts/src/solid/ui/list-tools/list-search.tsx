import { Show } from "solid-js";
import { joinClasses } from "../join-classes.js";
import { useT } from "../i18n/context.jsx";

export interface ListSearchProps {
  value: string;
  onInput: (value: string) => void;
  /** the accessible name of the field. */
  label: string;
  placeholder?: string;
  class?: string;
}

/** a text filter for a list, with a clear button; escape clears too. */
export function ListSearch(props: ListSearchProps) {
  const t = useT();
  let input: HTMLInputElement | undefined;
  const clear = () => {
    props.onInput("");
    input?.focus();
  };
  return (
    <div class={joinClasses("hx-list-search", props.class)}>
      <input ref={element => (input = element)} type="search" class="hx-list-search__input" aria-label={props.label}
        placeholder={props.placeholder ?? props.label} value={props.value} autocomplete="off" spellcheck={false}
        onInput={event => props.onInput(event.currentTarget.value)}
        onKeyDown={event => {
          if (event.key === "Escape" && props.value) {
            event.preventDefault();
            event.stopPropagation();
            clear();
          }
        }} />
      <Show when={props.value}>
        <button type="button" class="hx-list-search__clear" aria-label={t("list-search-clear")} onClick={clear}>
          <span aria-hidden="true">×</span>
        </button>
      </Show>
    </div>
  );
}
