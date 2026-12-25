import { For } from "solid-js";
import { Button, Pill } from "../../primitives/index.js";
import { OverflowBar } from "../overflow-bar.jsx";

export interface PillBarOption<T extends string = string> {
  id: T;
  label: string;
  disabled?: boolean;
}

export interface PillBarProps<T extends string = string> {
  label: string;
  options: readonly PillBarOption<T>[];
  selected: readonly T[];
  onSelectionChange: (selected: T[]) => void;
  multiple?: boolean;
}

export function PillBar<T extends string>(props: PillBarProps<T>) {
  return <OverflowBar>
    <div data-hx-pattern="pill-bar" role="group" aria-label={props.label}>
      <For each={props.options}>{option => <Button variant="ghost" disabled={option.disabled}
        aria-pressed={props.selected.includes(option.id)} onClick={() => props.onSelectionChange(
          props.selected.includes(option.id) ? props.selected.filter(id => id !== option.id)
            : props.multiple ? [...props.selected, option.id] : [option.id],
        )}><Pill>{option.label}</Pill></Button>}</For>
    </div>
  </OverflowBar>;
}
