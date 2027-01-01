import { createSignal, createUniqueId, Show } from "solid-js";
import { useT } from "../i18n/context.jsx";
import { IconButton } from "../primitives/index.js";
import { joinClasses } from "../join-classes.js";

export interface ToggleRowClasses {
  root?: string;
  copy?: string;
  label?: string;
  description?: string;
  help?: string;
  switch?: string;
}

export interface ToggleRowProps {
  label: string;
  description?: string;
  /** a short explanation behind a "?" button next to the label, shown inline when asked for. */
  help?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  class?: string;
  classes?: ToggleRowClasses;
}

export function ToggleRow(props: ToggleRowProps) {
  const t = useT();
  const id = createUniqueId();
  const [helping, setHelping] = createSignal(false);
  return (
    <div class={joinClasses("hx-toggle-row", props.classes?.root, props.class)}>
      <span class={joinClasses("hx-toggle-row__copy", props.classes?.copy)}>
        <span class="hx-toggle-row__heading">
          <span id={`${id}-label`} class={joinClasses("hx-toggle-row__label", props.classes?.label)}>{props.label}</span>
          <Show when={props.help}>
            <IconButton icon="question" class="hx-toggle-row__help-toggle" label={t("settings-help-about", { label: props.label })}
              aria-expanded={helping()} aria-controls={`${id}-help`} onClick={() => setHelping(!helping())} />
          </Show>
        </span>
        <Show when={props.help && helping()}>
          <span id={`${id}-help`} class={joinClasses("hx-toggle-row__help", props.classes?.help)}>{props.help}</span>
        </Show>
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
