import { createUniqueId, For, Show } from "solid-js";
import { joinClasses } from "../join-classes.js";

export interface SegmentedChoiceOption<T extends string> {
  value: T;
  label: string;
  detail?: string;
}

export interface SegmentedChoiceClasses {
  root?: string;
  label?: string;
  description?: string;
  group?: string;
  option?: string;
}

export interface SegmentedChoiceProps<T extends string> {
  label: string;
  options: readonly SegmentedChoiceOption<T>[];
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
  description?: string;
  class?: string;
  classes?: SegmentedChoiceClasses;
}

export function SegmentedChoice<T extends string>(props: SegmentedChoiceProps<T>) {
  const id = createUniqueId();
  let group: HTMLDivElement | undefined;

  // arrow keys move the selection like a regular radio group and keep focus on the chosen segment.
  const move = (from: number, step: number) => {
    const count = props.options.length;
    if (count === 0) return;
    const next = (from + step + count) % count;
    props.onChange(props.options[next].value);
    group?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next]?.focus();
  };

  return (
    <div class={joinClasses("hx-segmented", props.classes?.root, props.class)}>
      <span id={`${id}-label`} class={joinClasses("hx-segmented__label", props.classes?.label)}>{props.label}</span>
      <Show when={props.description}>
        <span id={`${id}-description`} class={joinClasses("hx-segmented__description", props.classes?.description)}>{props.description}</span>
      </Show>
      <div
        ref={element => (group = element)}
        role="radiogroup"
        class={joinClasses("hx-segmented__group", props.classes?.group)}
        aria-labelledby={`${id}-label`}
        aria-describedby={props.description ? `${id}-description` : undefined}
        aria-disabled={props.disabled ? "true" : undefined}
      >
        <For each={props.options}>
          {(option, index) => {
            const checked = () => option.value === props.value;
            return (
              <button
                type="button"
                role="radio"
                class={joinClasses("hx-segmented__option", props.classes?.option)}
                aria-checked={checked() ? "true" : "false"}
                aria-label={option.detail ? option.label : undefined}
                aria-describedby={option.detail ? `${id}-option-${index()}` : undefined}
                tabIndex={checked() ? 0 : -1}
                disabled={props.disabled}
                onClick={() => {
                  if (!checked()) props.onChange(option.value);
                }}
                onKeyDown={event => {
                  if (event.key === "ArrowRight" || event.key === "ArrowDown") {
                    event.preventDefault();
                    move(index(), 1);
                  } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
                    event.preventDefault();
                    move(index(), -1);
                  }
                }}
              >
                {option.label}
                <Show when={option.detail}>
                  <span class="hx-segmented__option-detail" id={`${id}-option-${index()}`}>{option.detail}</span>
                </Show>
              </button>
            );
          }}
        </For>
      </div>
    </div>
  );
}
