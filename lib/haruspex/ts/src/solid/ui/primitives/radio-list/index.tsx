import { createUniqueId, For } from "solid-js";

export interface RadioListProps {
  label: string;
  options: readonly { value: string; label: string; disabled?: boolean }[];
  value?: string;
  onChange: (value: string) => void;
  name?: string;
  disabled?: boolean;
  required?: boolean;
}

export function RadioList(props: RadioListProps & { layout?: "list" | "segmented" }) {
  const name = createUniqueId();
  return <fieldset data-hxp="radio-list" data-layout={props.layout ?? "list"} disabled={props.disabled}>
    <legend>{props.label}</legend>
    <div data-radio-options>
      <For each={props.options}>{option =>
        <label>
          <input type="radio" name={props.name ?? name} value={option.value} checked={props.value === option.value}
            disabled={option.disabled} required={props.required}
            onChange={event => props.onChange(event.currentTarget.value)} />
          <span>{option.label}</span>
        </label>
      }</For>
    </div>
  </fieldset>;
}
