import { createSignal, For, onMount, Show } from "solid-js";
import { joinClasses } from "../../join-classes.js";
import type { ChatReactionOption } from "../types.js";

export type ChatReactionsKey =
  | "reactions"
  | "add-reaction"
  | "pick-reaction"
  | "reaction-count"
  | "more-reactions"
  | "custom-reaction"
  | "cancel-custom-reaction";
export type ChatReactionsTranslate = (key: ChatReactionsKey, values?: { reaction: string; count: number }) => string;

export const DEFAULT_CUSTOM_REACTION_MAX_LENGTH = 8;

export interface ChatReactionPickerProps {
  options: readonly ChatReactionOption[];
  // keys the reader already added; shown as pressed.
  selected?: readonly string[];
  translate: ChatReactionsTranslate;
  onPick(key: string): void;
  onClose?(): void;
  // move focus to the first option when the picker opens.
  autofocus?: boolean;
  // "grid" wraps options in a small panel; "bar" is the round quick-react strip. defaults to "grid".
  variant?: "grid" | "bar";
  // adds a "+" option that swaps the grid for a text field; the typed key goes to onPick.
  allowCustom?: boolean;
  customMaxLength?: number;
  // adds a trailing button that asks the host to show more reactions.
  onMore?(): void;
  class?: string;
}

export function ChatReactionPicker(props: ChatReactionPickerProps) {
  const [custom, setCustom] = createSignal(false);
  let toolbar: HTMLDivElement | undefined;
  const buttons = () => Array.from(toolbar?.querySelectorAll<HTMLButtonElement>("button") ?? []);
  const focusAt = (index: number) => {
    const all = buttons();
    if (all.length === 0) return;
    all[(index + all.length) % all.length].focus({ preventScroll: true });
  };
  const leaveCustom = () => {
    setCustom(false);
    toolbar?.querySelector<HTMLButtonElement>(".hx-chat-reaction-picker__custom")?.focus();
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
      data-variant={props.variant ?? "grid"}
      onKeyDown={event => {
        if (event.target instanceof HTMLInputElement) return;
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
      <Show
        when={!custom()}
        fallback={
          <CustomReactionEntry
            maxLength={props.customMaxLength ?? DEFAULT_CUSTOM_REACTION_MAX_LENGTH}
            translate={props.translate}
            onSubmit={key => {
              setCustom(false);
              props.onPick(key);
            }}
            onCancel={leaveCustom}
          />
        }
      >
        <For each={props.options}>
          {(option, index) => (
            <button
              type="button"
              class="hx-chat-reaction-picker__option"
              aria-label={option.label ?? option.key}
              title={option.label ?? option.key}
              aria-pressed={props.selected?.includes(option.key) ? "true" : "false"}
              tabIndex={index() === 0 ? 0 : -1}
              onClick={() => props.onPick(option.key)}
            >
              {option.key}
            </button>
          )}
        </For>
        <Show when={props.allowCustom}>
          <button
            type="button"
            class="hx-chat-reaction-picker__custom"
            aria-label={props.translate("custom-reaction")}
            title={props.translate("custom-reaction")}
            tabIndex={props.options.length === 0 ? 0 : -1}
            onClick={() => setCustom(true)}
          >
            +
          </button>
        </Show>
        <Show when={props.onMore}>
          {onMore => (
            <button
              type="button"
              class="hx-chat-reaction-picker__more"
              aria-label={props.translate("more-reactions")}
              title={props.translate("more-reactions")}
              aria-expanded="false"
              tabIndex={props.options.length === 0 && !props.allowCustom ? 0 : -1}
              onClick={() => onMore()()}
            >
              <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
                <circle cx="9" cy="9" r="8" stroke="currentColor" stroke-width="1.5" />
                <circle cx="6" cy="7.5" r="1" fill="currentColor" />
                <circle cx="12" cy="7.5" r="1" fill="currentColor" />
                <path d="M5.5 11.5C6.5 13 11.5 13 12.5 11.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
              </svg>
            </button>
          )}
        </Show>
      </Show>
    </div>
  );
}

function CustomReactionEntry(props: {
  maxLength: number;
  translate: ChatReactionsTranslate;
  onSubmit(key: string): void;
  onCancel(): void;
}) {
  const [value, setValue] = createSignal("");
  let input: HTMLInputElement | undefined;
  onMount(() => input?.focus());
  const submit = () => {
    const key = value().trim();
    if (key) props.onSubmit(key);
  };

  return (
    <div class="hx-chat-reaction-picker__entry">
      <input
        ref={element => (input = element)}
        type="text"
        class="hx-chat-reaction-picker__input"
        aria-label={props.translate("custom-reaction")}
        placeholder={props.translate("custom-reaction")}
        maxLength={props.maxLength}
        value={value()}
        onInput={event => setValue(event.currentTarget.value)}
        onKeyDown={event => {
          if (event.key === "Enter") {
            event.preventDefault();
            submit();
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            props.onCancel();
          }
        }}
      />
      <button
        type="button"
        class="hx-chat-reaction-picker__cancel"
        aria-label={props.translate("cancel-custom-reaction")}
        onClick={() => props.onCancel()}
      >
        ×
      </button>
    </div>
  );
}
