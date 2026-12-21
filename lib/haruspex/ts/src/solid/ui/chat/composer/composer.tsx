import { createEffect, For, on, Show, type JSX } from "solid-js";
import { joinClasses } from "../../join-classes.js";

export type ChatComposerState = "ready" | "sending" | "offline";
export type ChatComposerKey = "message" | "send" | "sending" | "queue" | "offline" | "attachments" | "remove-attachment";

// an item the host already attached to the draft; the composer only shows it and reports removal.
export interface ChatComposerAttachment {
  id: string;
  label: string;
  icon?: JSX.Element;
}

export interface ChatComposerProps {
  draft: string;
  state: ChatComposerState;
  // `values.label` is set for "remove-attachment".
  translate: (key: ChatComposerKey, values?: { label: string }) => string;
  onDraftChange?(draft: string): void;
  onSend?(draft: string): void;
  disabled?: boolean;
  // defaults to the "message" string.
  placeholder?: string;
  maxLength?: number;
  // enter sends and shift-enter adds a line; false makes enter add a line too. defaults to true.
  sendOnEnter?: boolean;
  attachments?: readonly ChatComposerAttachment[];
  onRemoveAttachment?(id: string): void;
  // app content shown above the bar, such as a search panel.
  panel?: JSX.Element;
  // app controls before the text field; the hx-chat-composer__tool class gives buttons the bar look.
  leading?: JSX.Element;
  class?: string;
}

// keydown fired while an input method editor is still composing reports key code 229 in some browsers.
const IME_KEY_CODE = 229;

export function ChatComposer(props: ChatComposerProps) {
  let textarea: HTMLTextAreaElement | undefined;
  let composing = false;
  const sending = () => props.state === "sending";
  const offline = () => props.state === "offline";
  const attachments = () => props.attachments ?? [];
  const hasContent = () => props.draft.trim().length > 0 || attachments().length > 0;
  const canSend = () => !props.disabled && !sending() && !!props.onSend && hasContent();
  const send = () => {
    if (canSend()) props.onSend?.(props.draft);
  };

  // grow with the text; css caps the height and scrolls past it.
  const resize = () => {
    if (!textarea) return;
    textarea.style.height = "auto";
    if (textarea.scrollHeight === 0) {
      textarea.style.height = "";
      return;
    }
    textarea.style.height = `${textarea.scrollHeight + textarea.offsetHeight - textarea.clientHeight}px`;
  };
  createEffect(on(() => props.draft, resize));

  return (
    <form
      class={joinClasses("hx-chat-composer", props.class)}
      data-state={props.state}
      data-disabled={props.disabled ? "true" : undefined}
      onSubmit={event => {
        event.preventDefault();
        send();
      }}
    >
      <Show when={props.panel}>
        <div class="hx-chat-composer__panel">{props.panel}</div>
      </Show>
      <Show when={attachments().length > 0}>
        <ul class="hx-chat-composer__attachments" role="list" aria-label={props.translate("attachments")}>
          <For each={attachments()}>
            {attachment => (
              <li class="hx-chat-composer__attachment">
                <Show when={attachment.icon}>
                  <span class="hx-chat-composer__attachment-icon" aria-hidden="true">{attachment.icon}</span>
                </Show>
                <span class="hx-chat-composer__attachment-label" title={attachment.label}>{attachment.label}</span>
                <Show when={props.onRemoveAttachment}>
                  <button
                    type="button"
                    class="hx-chat-composer__attachment-remove"
                    aria-label={props.translate("remove-attachment", { label: attachment.label })}
                    disabled={props.disabled || sending()}
                    onClick={() => props.onRemoveAttachment?.(attachment.id)}
                  >
                    ×
                  </button>
                </Show>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <div class="hx-chat-composer__row">
        {props.leading}
        <textarea
          ref={element => (textarea = element)}
          rows={1}
          value={props.draft}
          aria-label={props.translate("message")}
          placeholder={props.placeholder ?? props.translate("message")}
          maxLength={props.maxLength}
          disabled={props.disabled}
          readOnly={sending() || !props.onDraftChange}
          onInput={event => props.onDraftChange?.(event.currentTarget.value)}
          onCompositionStart={() => (composing = true)}
          onCompositionEnd={() => (composing = false)}
          onKeyDown={event => {
            if (event.key !== "Enter" || event.shiftKey || props.sendOnEnter === false) return;
            if (composing || event.isComposing || event.keyCode === IME_KEY_CODE) return;
            event.preventDefault();
            send();
          }}
        />
        <button
          type="submit"
          class="hx-chat-composer__send"
          title={props.translate(offline() ? "queue" : "send")}
          disabled={!canSend()}
        >
          <svg class="hx-chat-composer__send-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
            <path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          <span class="hx-chat-composer__send-label">{props.translate(offline() ? "queue" : "send")}</span>
        </button>
      </div>
      <div role="status" class="hx-chat-composer__status">
        <Show when={sending()}>{props.translate("sending")}</Show>
        <Show when={offline()}>{props.translate("offline")}</Show>
      </div>
    </form>
  );
}
