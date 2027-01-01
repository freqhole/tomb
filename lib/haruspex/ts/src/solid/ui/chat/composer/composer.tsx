import { createEffect, createUniqueId, For, on, Show, type JSX } from "solid-js";
import { joinClasses } from "../../join-classes.js";
import { useT } from "../../i18n/context.jsx";
import { IconButton } from "../../primitives/index.js";
import { ChatQuote } from "../thread/reply-quote.jsx";
import type { ChatComposerContext } from "./compose-state.js";
import { ChatSealIndicator, isChatSealBlocked, type ChatSealStatus } from "./seal-status.jsx";

export type ChatComposerState = "ready" | "sending" | "offline";

// an item the host already attached to the draft; the composer only shows it and reports removal.
export interface ChatComposerAttachment {
  id: string;
  label: string;
  icon?: JSX.Element;
}

export interface ChatComposerProps {
  draft: string;
  state: ChatComposerState;
  onDraftChange?(draft: string): void;
  onSend?(draft: string): void;
  disabled?: boolean;
  // optional seal indicator; unavailable sealing disables the composer.
  sealStatus?: ChatSealStatus;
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
  // replying to or editing a message: a bar above the field with cancel; escape cancels too.
  context?: ChatComposerContext;
  onCancelContext?(): void;
  class?: string;
}

// keydown fired while an input method editor is still composing reports key code 229 in some browsers.
const IME_KEY_CODE = 229;

export function ChatComposer(props: ChatComposerProps) {
  const t = useT();
  const sealDescription = createUniqueId();
  let textarea: HTMLTextAreaElement | undefined;
  let composing = false;
  const sending = () => props.state === "sending";
  const offline = () => props.state === "offline";
  const attachments = () => props.attachments ?? [];
  const hasContent = () => props.draft.trim().length > 0 || attachments().length > 0;
  const disabled = () => props.disabled || isChatSealBlocked(props.sealStatus);
  const canSend = () => !disabled() && !sending() && !!props.onSend && hasContent();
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
  // choosing reply or edit hands the field focus, as the other chat apps do.
  createEffect(on(() => props.context, context => {
    if (context) textarea?.focus({ preventScroll: true });
  }, { defer: true }));
  const editing = () => props.context?.kind === "edit";
  const replyQuote = () => (props.context?.kind === "reply" ? props.context.quote : undefined);
  const sendLabel = () => t(editing() ? "chat-save-edit" : offline() ? "chat-queue" : "chat-send");

  return (
    <form
      class={joinClasses("hx-chat-composer", props.class)}
      data-state={props.state}
      data-disabled={disabled() ? "true" : undefined}
      onSubmit={event => {
        event.preventDefault();
        send();
      }}
    >
      <Show when={props.panel}>
        <div class="hx-chat-composer__panel">{props.panel}</div>
      </Show>
      <Show when={props.context}>
        {context => (
          <div class="hx-chat-composer__context" data-kind={context().kind}>
            <Show when={replyQuote()} fallback={<span class="hx-chat-composer__context-label">{t("chat-editing")}</span>}>
              {quote => (
                <div class="hx-chat-composer__context-quote">
                  <span class="hx-chat-composer__context-label">{t("chat-replying-to", { name: quote().sender ?? t("chat-you") })}</span>
                  <ChatQuote quote={{ ...quote(), sender: undefined }} />
                </div>
              )}
            </Show>
            <Show when={props.onCancelContext}>
              {cancel => <IconButton icon="close" label={t(editing() ? "chat-cancel-edit" : "chat-cancel-reply")}
                title={t(editing() ? "chat-cancel-edit" : "chat-cancel-reply")} onClick={() => {
                  cancel()();
                  textarea?.focus({ preventScroll: true });
                }} />}
            </Show>
          </div>
        )}
      </Show>
      <Show when={attachments().length > 0}>
        <ul class="hx-chat-composer__attachments" role="list" aria-label={t("chat-attachments")}>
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
                    aria-label={t("chat-remove-attachment", { label: attachment.label })}
                    disabled={disabled() || sending()}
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
        <Show when={props.sealStatus}>
          {status => <ChatSealIndicator status={status()} descriptionId={sealDescription} />}
        </Show>
        {props.leading}
        <textarea
          ref={element => (textarea = element)}
          rows={1}
          value={props.draft}
          aria-label={t("chat-message")}
          aria-describedby={props.sealStatus ? sealDescription : undefined}
          placeholder={props.placeholder ?? t("chat-message")}
          maxLength={props.maxLength}
          disabled={disabled()}
          readOnly={sending() || !props.onDraftChange}
          onInput={event => props.onDraftChange?.(event.currentTarget.value)}
          onCompositionStart={() => (composing = true)}
          onCompositionEnd={() => (composing = false)}
          onKeyDown={event => {
            if (event.key === "Escape" && props.context && props.onCancelContext) {
              event.preventDefault();
              props.onCancelContext();
              return;
            }
            if (event.key !== "Enter" || event.shiftKey || props.sendOnEnter === false) return;
            if (composing || event.isComposing || event.keyCode === IME_KEY_CODE) return;
            event.preventDefault();
            send();
          }}
        />
        <button
          type="submit"
          class="hx-chat-composer__send"
          title={sendLabel()}
          disabled={!canSend()}
        >
          <svg class="hx-chat-composer__send-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
            <path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          <span class="hx-chat-composer__send-label">{sendLabel()}</span>
        </button>
      </div>
      <div role="status" class="hx-chat-composer__status">
        <Show when={sending()}>{t("chat-sending")}</Show>
        <Show when={offline()}>{t("chat-offline")}</Show>
        <Show when={props.sealStatus === "confirming"}>{t("chat-confirming-note")}</Show>
      </div>
    </form>
  );
}
