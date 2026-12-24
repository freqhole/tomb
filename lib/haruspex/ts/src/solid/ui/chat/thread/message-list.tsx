import { createMemo, For, Show, type JSX } from "solid-js";
import { joinClasses } from "../../join-classes.js";
import { MemberAvatarStack, memberInitial } from "../../people/member-avatar-stack.jsx";
import { EmptyState } from "../../shared/empty-state.jsx";
import { useT } from "../../i18n/context.jsx";
import { ChatReactionRow } from "../reactions/reaction-row.jsx";
import type { ChatMessage, ChatMessageDay, ChatReactionOption, ChatReader } from "../types.js";
import { DEFAULT_CHAT_GROUP_WINDOW_MS, groupMessages } from "./group-messages.js";
import { flattenMessageDays, placeReadReceipts } from "./thread-logic.js";

export type { ChatMessage, ChatMessageDay, ChatMessageStatus } from "../types.js";

// pointer and context menu events on a message row, so a host overlay can anchor to the row element.
export type ChatMessagePointerEvent = PointerEvent | MouseEvent;

export interface ChatMessageListProps {
  groups: readonly ChatMessageDay[];
  // consecutive messages from one author within this window collapse their avatar and name; 0 turns it off.
  groupWindowMs?: number;
  // replaces the default initials avatar in the gutter of the first message of a run.
  avatar?: (message: ChatMessage) => JSX.Element;
  showReactions?: boolean;
  reactionOptions?: readonly ChatReactionOption[];
  onReact?(messageId: string, key: string): void;
  onUnreact?(messageId: string, key: string): void;
  // the "new" line is drawn before this message, with this label.
  unreadBeforeId?: string;
  unreadLabel?: string;
  // text next to the read receipt avatars, for example "read by sluggo".
  showReaderNames?: boolean;
  // host content under the message text, for example reactions.
  renderExtras?: (message: ChatMessage) => JSX.Element;
  onMessagePointer?(message: ChatMessage, row: HTMLElement, event: ChatMessagePointerEvent): void;
  class?: string;
}

export function ChatMessageList(props: ChatMessageListProps) {
  const t = useT();
  const readerNames = ([first, second, ...more]: readonly ChatReader[]) => !second
    ? t("chat-read-by", { name: first.name })
    : more.length
      ? t("chat-read-by-more", { first: first.name, second: second.name, more: more.length })
      : t("chat-read-by-two", { first: first.name, second: second.name });
  const receipts = createMemo(() => placeReadReceipts(flattenMessageDays(props.groups)));
  const name = (message: ChatMessage) => (message.direction === "own" ? t("chat-you") : message.sender);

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
              {status => (
                <span class="hx-chat-messages__status" data-status={status()} title={status() === "delivered" ? t("chat-delivered") : undefined}>
                  <Show when={status() === "delivered"} fallback={t(`chat-${status()}`)}>
                    <svg class="hx-chat-messages__delivered-icon" viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M3 8.5l3.2 3L13 4.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
                    </svg>
                    <span class="hx-chat-messages__status-label">{t("chat-delivered")}</span>
                  </Show>
                </span>
              )}
            </Show>
          </p>
          {props.renderExtras?.(message)}
          <Show when={props.showReactions}>
            <ChatReactionRow
              messageId={message.id}
              reactions={message.reactions}
              options={props.reactionOptions}
              onReact={props.onReact}
              onUnreact={props.onUnreact}
            />
          </Show>
        </div>
        <Show when={receipts().get(message.id)}>
          {readers => (
            <div class="hx-chat-messages__readers">
              <Show when={props.showReaderNames}>
                <span>{readerNames(readers())}</span>
              </Show>
              <MemberAvatarStack members={readers()} size="sm" max={5} ring={false} title={props.showReaderNames ? readerNames(readers()) : undefined} />
            </div>
          )}
        </Show>
      </li>
    );
  };

  return (
    <section class={joinClasses("hx-chat-messages", props.class)} aria-label={t("chat-messages")}>
      <For each={props.groups} fallback={<EmptyState title={t("chat-no-messages")} />}>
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
                        <li class="hx-chat-messages__unread">{props.unreadLabel}</li>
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
