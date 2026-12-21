import { createMemo, For, Show, type JSX } from "solid-js";
import { joinClasses } from "../../join-classes.js";
import { MemberAvatarStack, memberInitial } from "../../people/member-avatar-stack.jsx";
import { EmptyState } from "../../shared/empty-state.jsx";
import type { ChatReactionsTranslate } from "../reactions/reaction-picker.jsx";
import { ChatReactionRow } from "../reactions/reaction-row.jsx";
import type { ChatMessage, ChatMessageDay, ChatMessageStatus, ChatReactionOption, ChatReader } from "../types.js";
import { DEFAULT_CHAT_GROUP_WINDOW_MS, groupMessages } from "./group-messages.js";
import { flattenMessageDays, placeReadReceipts } from "./thread-logic.js";

export type { ChatMessage, ChatMessageDay, ChatMessageStatus } from "../types.js";

export type ChatMessageListKey = "messages" | "no-messages" | "you" | ChatMessageStatus;

// pointer and context menu events on a message row, so a host overlay can anchor to the row element.
export type ChatMessagePointerEvent = PointerEvent | MouseEvent;

export interface ChatMessageListProps {
  groups: readonly ChatMessageDay[];
  translate: (key: ChatMessageListKey) => string;
  // consecutive messages from one author within this window collapse their avatar and name; 0 turns it off.
  groupWindowMs?: number;
  // replaces the default initials avatar in the gutter of the first message of a run.
  avatar?: (message: ChatMessage) => JSX.Element;
  // reactions show when this is set; the add button also needs reactionOptions and onReact.
  translateReactions?: ChatReactionsTranslate;
  reactionOptions?: readonly ChatReactionOption[];
  onReact?(messageId: string, key: string): void;
  onUnreact?(messageId: string, key: string): void;
  // the "new" line is drawn before this message, with this label.
  unreadBeforeId?: string;
  unreadLabel?: string;
  // text next to the read receipt avatars, for example "read by sluggo".
  translateReaders?: (readers: readonly ChatReader[]) => string;
  // host content under the message text, for example reactions.
  renderExtras?: (message: ChatMessage) => JSX.Element;
  onMessagePointer?(message: ChatMessage, row: HTMLElement, event: ChatMessagePointerEvent): void;
  class?: string;
}

export function ChatMessageList(props: ChatMessageListProps) {
  const receipts = createMemo(() => placeReadReceipts(flattenMessageDays(props.groups)));
  const name = (message: ChatMessage) => (message.direction === "own" ? props.translate("you") : message.sender);

  const row = (message: ChatMessage, continued: () => boolean) => {
    let element: HTMLLIElement | undefined;
    const pointer = (event: ChatMessagePointerEvent) => {
      if (element) props.onMessagePointer?.(message, element, event);
    };
    return (
      <li
        ref={el => (element = el)}
        class="hx-chat-messages__message"
        data-message-id={message.id}
        data-direction={message.direction}
        data-continued={continued() ? "true" : undefined}
        onPointerDown={pointer}
        onPointerMove={pointer}
        onPointerUp={pointer}
        onPointerCancel={pointer}
        onContextMenu={pointer}
      >
        <div class="hx-chat-messages__gutter">
          <Show
            when={!continued()}
            fallback={<span class="hx-chat-messages__gutter-time">{message.timeLabel}</span>}
          >
            <Show
              when={props.avatar}
              fallback={
                <span class={joinClasses("hx-avatar", message.accent && `hx-avatar--${message.accent}`)} aria-hidden="true">
                  {memberInitial(name(message))}
                </span>
              }
            >
              {avatar => avatar()(message)}
            </Show>
          </Show>
        </div>
        <div class="hx-chat-messages__body">
          <Show
            when={!continued()}
            fallback={<span class="hx-chat-messages__hidden-sender">{name(message)}</span>}
          >
            <p class="hx-chat-messages__header">
              <span class="hx-chat-messages__sender">{name(message)}</span>
              <span class="hx-chat-messages__time">{message.timeLabel}</span>
            </p>
          </Show>
          <p class="hx-chat-messages__text">
            {message.text}
            <Show when={message.direction === "own" && message.status}>
              {status => <span class="hx-chat-messages__status" data-status={status()}>{props.translate(status())}</span>}
            </Show>
          </p>
          {props.renderExtras?.(message)}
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
        <Show when={receipts().get(message.id)}>
          {readers => (
            <div class="hx-chat-messages__readers">
              <Show when={props.translateReaders}>
                {translate => <span>{translate()(readers())}</span>}
              </Show>
              <MemberAvatarStack members={readers()} size="sm" max={5} ring={false} title={props.translateReaders?.(readers())} />
            </div>
          )}
        </Show>
      </li>
    );
  };

  return (
    <section class={joinClasses("hx-chat-messages", props.class)} aria-label={props.translate("messages")}>
      <For each={props.groups} fallback={<EmptyState title={props.translate("no-messages")} />}>
        {group => {
          const grouped = createMemo(() => groupMessages(group.messages, props.groupWindowMs ?? DEFAULT_CHAT_GROUP_WINDOW_MS));
          return (
            <div class="hx-chat-messages__day">
              <h4 class="hx-chat-messages__day-label"><time dateTime={group.date}>{group.label}</time></h4>
              <ol role="list">
                <For each={group.messages}>
                  {(message, index) => (
                    <>
                      <Show when={props.unreadBeforeId === message.id}>
                        <li class="hx-chat-messages__unread" role="separator" aria-label={props.unreadLabel}>
                          <span aria-hidden="true">{props.unreadLabel}</span>
                        </li>
                      </Show>
                      {row(message, () => (grouped()[index()]?.continued ?? false) && props.unreadBeforeId !== message.id)}
                    </>
                  )}
                </For>
              </ol>
            </div>
          );
        }}
      </For>
    </section>
  );
}
