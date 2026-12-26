import { createUniqueId, Show } from "solid-js";
import { joinClasses } from "../join-classes.js";

export interface ToggleRowClasses {
  root?: string;
  copy?: string;
  label?: string;
  description?: string;
  switch?: string;
}

export interface ToggleRowProps {
  label: string;
  description?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  class?: string;
  classes?: ToggleRowClasses;
}

export function ToggleRow(props: ToggleRowProps) {
  const id = createUniqueId();
  return (
    <div class={joinClasses("hx-toggle-row", props.classes?.root, props.class)}>
      <span class={joinClasses("hx-toggle-row__copy", props.classes?.copy)}>
        <span id={`${id}-label`} class={joinClasses("hx-toggle-row__label", props.classes?.label)}>{props.label}</span>
        <Show when={props.description}>
          <span id={`${id}-description`} class={joinClasses("hx-toggle-row__description", props.classes?.description)}>{props.description}</span>
        </Show>
      </span>
      <button
        type="button"
        role="switch"
        class={joinClasses("hx-switch", props.classes?.switch)}
        aria-checked={props.checked ? "true" : "false"}
        aria-labelledby={`${id}-label`}
        aria-describedby={props.description ? `${id}-description` : undefined}
        disabled={props.disabled}
        onClick={() => props.onChange(!props.checked)}
      >
        <span class="hx-switch__thumb" aria-hidden="true" />
      </button>
    </div>
  );
}
