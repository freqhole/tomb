import { joinClasses } from "../join-classes.js";
import { SearchField } from "../patterns/search-field/index.jsx";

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
  return (
    <div class={joinClasses("hx-list-search", props.class)}>
      <SearchField label={props.label} placeholder={props.placeholder ?? props.label}
        value={props.value} autocomplete="off" spellcheck={false} onValueChange={props.onInput}
        onKeyDown={event => {
          if (event.key === "Escape" && props.value) {
            event.preventDefault();
            event.stopPropagation();
            props.onInput("");
          }
        }} />
    </div>
  );
}
