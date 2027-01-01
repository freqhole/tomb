import { Index, Show } from "solid-js";
import { joinClasses } from "../join-classes.js";
import { OverflowBar } from "../patterns/overflow-bar.jsx";
import { holdHandlers } from "../patterns/pill-bar/long-press.js";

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

/**
 * toggle buttons that narrow a list, kept to one row that scrolls sideways; the caller decides what a selection means.
 * holding a chip (or its context menu) selects only that chip.
 */
export function FilterChips<V extends string>(props: FilterChipsProps<V>) {
  const pressed = (value: V) => props.selected.includes(value);
  const toggle = (value: V) => {
    if (props.multiple) props.onChange(pressed(value) ? props.selected.filter(item => item !== value) : [...props.selected, value]);
    else props.onChange(pressed(value) ? [] : [value]);
  };
  // a chip that would narrow to nothing is hidden, unless it is still pressed and needs to be released.
  const shown = () => props.options.filter(option => option.count !== 0 || pressed(option.value));
  return (
    <Show when={shown().length > 0}><OverflowBar>
      <div role="group" aria-label={props.label} class={joinClasses("hx-filter-chips", props.class)}>
        {/* index keeps each button when hosts rebuild options with new counts, so focus stays put */}
        <Index each={shown()}>{option => (
          <button type="button" class="hx-filter-chips__chip" aria-pressed={pressed(option().value)}
            {...holdHandlers(() => props.onChange([option().value]), () => toggle(option().value))}>
            {option().label}
            <Show when={option().count !== undefined}>
              <span class="hx-filter-chips__count">{option().count}</span>
            </Show>
          </button>
        )}</Index>
      </div>
    </OverflowBar></Show>
  );
}
