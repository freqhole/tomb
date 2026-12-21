import { For, Show } from "solid-js";
import { joinClasses } from "../join-classes.js";
import { EmptyState } from "../shared/empty-state.jsx";

export type ChatMessageStatus = "pending" | "failed" | "sent" | "delivered";

interface ChatMessageContent {
  id: string;
  text: string;
  timeLabel: string;
}

export type ChatMessage = ChatMessageContent & (
  | { direction: "own"; status?: ChatMessageStatus }
  | { direction: "theirs"; sender: string }
);

export interface ChatMessageDay {
  date: string;
  label: string;
  messages: readonly ChatMessage[];
}

export type ChatMessageListKey = "messages" | "no-messages" | "you" | ChatMessageStatus;

export interface ChatMessageListProps {
  groups: readonly ChatMessageDay[];
  translate: (key: ChatMessageListKey) => string;
  class?: string;
}

export function ChatMessageList(props: ChatMessageListProps) {
  return (
    <section class={joinClasses("hx-chat-messages", props.class)} aria-label={props.translate("messages")}>
      <For each={props.groups} fallback={<EmptyState title={props.translate("no-messages")} />}>
        {group => (
          <div class="hx-chat-messages__day">
            <h4><time dateTime={group.date}>{group.label}</time></h4>
            <ol role="list">
              <For each={group.messages}>{message => (
                <li class="hx-chat-messages__message" data-direction={message.direction}>
                  <p class="hx-chat-messages__sender">{message.direction === "own" ? props.translate("you") : message.sender}</p>
                  <p class="hx-chat-messages__text">{message.text}</p>
                  <div class="hx-chat-messages__meta">
                    <span>{message.timeLabel}</span>
                    <Show when={message.direction === "own" && message.status}>
                      {status => <span data-status={status()}>{props.translate(status())}</span>}
                    </Show>
                  </div>
                </li>
              )}</For>
            </ol>
          </div>
        )}
      </For>
    </section>
  );
}
