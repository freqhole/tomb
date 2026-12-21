import { For, Show, type JSX } from "solid-js";
import { joinClasses } from "../join-classes.js";
import { EmptyState } from "../shared/empty-state.jsx";
import { DEFAULT_CHAT_GROUP_WINDOW_MS, groupMessages } from "./group-messages.js";
import type { ChatReactionsTranslate } from "./reaction-picker.jsx";
import { ChatReactionRow } from "./reaction-row.jsx";
import type { ChatMessage, ChatMessageDay, ChatMessageStatus, ChatReactionOption } from "./types.js";

export type { ChatMessage, ChatMessageDay, ChatMessageStatus } from "./types.js";

export type ChatMessageListKey = "messages" | "no-messages" | "you" | ChatMessageStatus;

export interface ChatMessageListProps {
  groups: readonly ChatMessageDay[];
  translate: (key: ChatMessageListKey) => string;
  // consecutive messages from one author within this window collapse their avatar and name; 0 turns it off.
  groupWindowMs?: number;
  avatar?: (message: ChatMessage) => JSX.Element;
  // reactions show when this is set; the add button also needs reactionOptions and onReact.
  translateReactions?: ChatReactionsTranslate;
  reactionOptions?: readonly ChatReactionOption[];
  onReact?(messageId: string, key: string): void;
  onUnreact?(messageId: string, key: string): void;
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
              <For each={groupMessages(group.messages, props.groupWindowMs ?? DEFAULT_CHAT_GROUP_WINDOW_MS)}>{({ message, continued }) => (
                <li
                  class="hx-chat-messages__message"
                  data-direction={message.direction}
                  data-continued={continued ? "true" : undefined}
                  data-avatar={props.avatar ? "true" : undefined}
                >
                  <Show when={props.avatar}>
                    {avatar => <span class="hx-chat-messages__avatar">{continued ? null : avatar()(message)}</span>}
                  </Show>
                  <div class="hx-chat-messages__body">
                    <p class="hx-chat-messages__sender">{message.direction === "own" ? props.translate("you") : message.sender}</p>
                    <p class="hx-chat-messages__text">{message.text}</p>
                    <div class="hx-chat-messages__meta">
                      <span>{message.timeLabel}</span>
                      <Show when={message.direction === "own" && message.status}>
                        {status => <span data-status={status()}>{props.translate(status())}</span>}
                      </Show>
                    </div>
                    <Show when={props.translateReactions}>
                      {translate => (
                        <ChatReactionRow
                          messageId={message.id}
                          reactions={message.reactions}
                          options={props.reactionOptions}
                          translate={translate()}
                          onReact={props.onReact}
                          onUnreact={props.onUnreact}
                        />
                      )}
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
