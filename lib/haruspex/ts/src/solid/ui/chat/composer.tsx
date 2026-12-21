import { Show } from "solid-js";
import { joinClasses } from "../join-classes.js";

export type ChatComposerState = "ready" | "sending" | "offline";
export type ChatComposerKey = "message" | "send" | "sending" | "queue" | "offline";

export interface ChatComposerProps {
  draft: string;
  state: ChatComposerState;
  translate: (key: ChatComposerKey) => string;
  onDraftChange?(draft: string): void;
  onSend?(draft: string): void;
  class?: string;
}

export function ChatComposer(props: ChatComposerProps) {
  const sending = () => props.state === "sending";
  const offline = () => props.state === "offline";
  const canSend = () => !sending() && !!props.onSend && props.draft.trim().length > 0;

  return (
    <form
      class={joinClasses("hx-chat-composer", props.class)}
      onSubmit={event => {
        event.preventDefault();
        if (canSend()) props.onSend?.(props.draft);
      }}
    >
      <label>
        {props.translate("message")}
        <textarea
          rows={2}
          value={props.draft}
          readOnly={sending() || !props.onDraftChange}
          onInput={event => props.onDraftChange?.(event.currentTarget.value)}
        />
      </label>
      <div class="hx-chat-composer__controls">
        <div role="status">
          <Show when={sending()}>{props.translate("sending")}</Show>
          <Show when={offline()}>{props.translate("offline")}</Show>
        </div>
        <button type="submit" class="hx-button hx-button--primary" disabled={!canSend()}>
          {props.translate(offline() ? "queue" : "send")}
        </button>
      </div>
    </form>
  );
}
