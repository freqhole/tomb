import { For, onMount } from "solid-js";
import { joinClasses } from "../join-classes.js";
import type { ChatReactionOption } from "./types.js";

export type ChatReactionsKey = "reactions" | "add-reaction" | "pick-reaction" | "reaction-count";
export type ChatReactionsTranslate = (key: ChatReactionsKey, values?: { reaction: string; count: number }) => string;

export interface ChatReactionPickerProps {
  options: readonly ChatReactionOption[];
  // keys the reader already added; shown as pressed.
  selected?: readonly string[];
  translate: ChatReactionsTranslate;
  onPick(key: string): void;
  onClose?(): void;
  // move focus to the first option when the picker opens.
  autofocus?: boolean;
  class?: string;
}

export function ChatReactionPicker(props: ChatReactionPickerProps) {
  let toolbar: HTMLDivElement | undefined;
  const buttons = () => Array.from(toolbar?.querySelectorAll<HTMLButtonElement>("button") ?? []);
  const focusAt = (index: number) => {
    const all = buttons();
    if (all.length === 0) return;
    all[(index + all.length) % all.length].focus();
  };

  onMount(() => {
    if (props.autofocus) focusAt(0);
  });

  return (
    <div
      ref={element => (toolbar = element)}
      role="toolbar"
      aria-label={props.translate("pick-reaction")}
      class={joinClasses("hx-chat-reaction-picker", props.class)}
      onKeyDown={event => {
        const index = buttons().indexOf(document.activeElement as HTMLButtonElement);
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          props.onClose?.();
        } else if (event.key === "ArrowRight" || event.key === "ArrowDown") {
          event.preventDefault();
          focusAt(index + 1);
        } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
          event.preventDefault();
          focusAt(index - 1);
        } else if (event.key === "Home") {
          event.preventDefault();
          focusAt(0);
        } else if (event.key === "End") {
          event.preventDefault();
          focusAt(-1);
        }
      }}
    >
      <For each={props.options}>
        {(option, index) => (
          <button
            type="button"
            class="hx-chat-reaction-picker__option"
            aria-label={option.label ?? option.key}
            aria-pressed={props.selected?.includes(option.key) ? "true" : "false"}
            tabIndex={index() === 0 ? 0 : -1}
            onClick={() => props.onPick(option.key)}
          >
            {option.key}
          </button>
        )}
      </For>
    </div>
  );
}
