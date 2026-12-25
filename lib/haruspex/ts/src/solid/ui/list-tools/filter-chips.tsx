import { Index, Show } from "solid-js";
import { joinClasses } from "../join-classes.js";

export interface FilterChipOption<V extends string> {
  value: V;
  label: string;
  count?: number;
}

export interface FilterChipsProps<V extends string> {
  /** the accessible name of the chip group. */
  label: string;
  options: readonly FilterChipOption<V>[];
  /** empty means no filter. */
  selected: readonly V[];
  /** several chips at once; otherwise one, and pressing it again clears it. */
  multiple?: boolean;
  onChange: (selected: V[]) => void;
  class?: string;
}

/** toggle buttons that narrow a list; the caller decides what a selection means. */
export function FilterChips<V extends string>(props: FilterChipsProps<V>) {
  const pressed = (value: V) => props.selected.includes(value);
  const toggle = (value: V) => {
    if (props.multiple) props.onChange(pressed(value) ? props.selected.filter(item => item !== value) : [...props.selected, value]);
    else props.onChange(pressed(value) ? [] : [value]);
  };
  return (
    <Show when={props.options.length > 0}>
      <div role="group" aria-label={props.label} class={joinClasses("hx-filter-chips", props.class)}>
        {/* index keeps each button when hosts rebuild options with new counts, so focus stays put */}
        <Index each={props.options}>{option => (
          <button type="button" class="hx-filter-chips__chip" aria-pressed={pressed(option().value)} onClick={() => toggle(option().value)}>
            {option().label}
            <Show when={option().count !== undefined}>
              <span class="hx-filter-chips__count">{option().count}</span>
            </Show>
          </button>
        )}</Index>
      </div>
    </Show>
  );
}
