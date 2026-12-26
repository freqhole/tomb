import { createMemo, Show, untrack, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";
import { joinClasses } from "../../join-classes.js";
import { MemberAvatarStack, memberInitial } from "../../people/member-avatar-stack.jsx";
import { PersonProfileRef } from "../../people/person-profile-ref.jsx";
import { useDateFormatter, useT } from "../../i18n/context.jsx";
import { ChatReactionRow } from "../reactions/reaction-row.jsx";
import type { ChatMessage, ChatMessageDay, ChatMessageStatus, ChatReactionOption, ChatReader } from "../types.js";

// pointer and context menu events on a message row, so a host overlay can anchor to the row element.
export type ChatMessagePointerEvent = PointerEvent | MouseEvent;

export interface ChatMessageRowOptions {
  // replaces the default initials avatar in the gutter of the first message of a run.
  avatar?: (message: ChatMessage) => JSX.Element;
  showReactions?: boolean;
  reactionOptions?: readonly ChatReactionOption[];
  onReact?(messageId: string, key: string): void;
  onUnreact?(messageId: string, key: string): void;
  // text next to the read receipt avatars, for example "read by sluggo".
  showReaderNames?: boolean;
  // host content under the message text, for example reactions.
  renderExtras?: (message: ChatMessage) => JSX.Element;
  onMessagePointer?(message: ChatMessage, row: HTMLElement, event: ChatMessagePointerEvent): void;
}

interface ChatMessageRowProps extends ChatMessageRowOptions {
  message: ChatMessage;
  continued: boolean;
  // sent in the same minute as the previous message of the run, so its time is not repeated.
  sameMinute?: boolean;
  readers?: readonly ChatReader[];
  element: "li" | "div";
}

export function ChatMessageRow(props: ChatMessageRowProps) {
  const t = useT();
  const date = useDateFormatter();
  // a view that always reads the current props.message, so a host passing a new object for the same message
  // updates this row and its extras in place instead of remounting them (a remounted picture flickers).
  const message = currentMessage(() => props.message);
  const dateTime = () => message.sentAt === undefined ? undefined : new Date(message.sentAt).toISOString();
  // the exact time on hover; the day comes from the formatter, the time from the host's label.
  const exactTime = () => message.sentAt === undefined
    ? message.timeLabel
    : t("chat-sent-at", { day: date(message.sentAt, "day"), time: message.timeLabel });
  const name = () => (message.direction === "own" ? t("chat-you") : message.sender);
  const readerNames = ([first, second, ...more]: readonly ChatReader[]) => !second
    ? t("chat-read-by", { name: first.name })
    : more.length
      ? t("chat-read-by-more", { first: first.name, second: second.name, more: more.length })
      : t("chat-read-by-two", { first: first.name, second: second.name });
  // called again only when the host passes a different function; the extras track the message themselves.
  const extras = createMemo(() => {
    const render = props.renderExtras;
    return render && untrack(() => render(message));
  });
  let element: HTMLElement | undefined;
  const pointer = (event: ChatMessagePointerEvent) => {
    if (element) props.onMessagePointer?.(props.message, element, event);
  };
  return (
    <Dynamic
      component={props.element}
      ref={(el: HTMLElement) => (element = el)}
      class="hx-chat-messages__message"
      data-message-id={message.id}
      data-direction={message.direction}
      data-continued={props.continued ? "true" : undefined}
      onPointerDown={pointer}
      onPointerMove={pointer}
      onPointerUp={pointer}
      onPointerCancel={pointer}
      onContextMenu={pointer}
    >
      <div class="hx-chat-messages__gutter">
        <Show
          when={!props.continued}
          fallback={
            <time class="hx-chat-messages__gutter-time" dateTime={dateTime()} title={exactTime()} data-same-minute={props.sameMinute ? "true" : undefined}>
              {message.timeLabel}
            </time>
          }
        >
          <Show
            when={props.avatar}
            fallback={
              <Show when={message.direction === "theirs" && message.authorId} fallback={
                <span class={joinClasses("hx-avatar", message.accent && `hx-avatar--${message.accent}`)} aria-hidden="true">
                  {memberInitial(name())}
                </span>
              }>
                {author => <PersonProfileRef avatarOnly person={{ id: author(), name: name(), accent: message.accent }} />}
              </Show>
            }
          >
            {avatar => {
              const render = avatar();
              return untrack(() => render(message));
            }}
          </Show>
        </Show>
        <Show when={message.direction === "own" && message.status}>
          {status => <ChatMessageStatusIcon status={status()} />}
        </Show>
      </div>
      <div class="hx-chat-messages__body">
        <Show
          when={!props.continued}
          fallback={<span class="hx-chat-messages__hidden-sender">{name()}</span>}
        >
          <p class="hx-chat-messages__header">
            <Show when={message.direction === "theirs" && message.authorId} fallback={<span class="hx-chat-messages__sender">{name()}</span>}>
              {authorId => <PersonProfileRef nameOnly person={{ id: authorId(), name: name(), accent: message.accent }}
                label={<span class="hx-chat-messages__sender">{name()}</span>} />}
            </Show>
            <time class="hx-chat-messages__time" dateTime={dateTime()} title={exactTime()}>{message.timeLabel}</time>
          </p>
        </Show>
        <p class="hx-chat-messages__text">{message.text}</p>
        {extras()}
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
      <Show when={props.readers}>
        {readers => (
          <div class="hx-chat-messages__readers">
            <Show when={props.showReaderNames}>
              <span>{readerNames(readers())}</span>
            </Show>
            <MemberAvatarStack members={readers()} size="sm" max={5} ring={false} title={props.showReaderNames ? readerNames(readers()) : undefined} />
          </div>
        )}
      </Show>
    </Dynamic>
  );
}

function currentMessage(read: () => ChatMessage): ChatMessage {
  const target = (): object => read();
  return new Proxy({} as ChatMessage, {
    get: (_, key) => Reflect.get(target(), key),
    has: (_, key) => Reflect.has(target(), key),
    ownKeys: () => Reflect.ownKeys(target()),
    getOwnPropertyDescriptor: (_, key) => {
      const descriptor = Reflect.getOwnPropertyDescriptor(target(), key);
      return descriptor && { ...descriptor, configurable: true };
    },
  });
}

// factories, so each row gets its own nodes.
const STATUS_ICONS: Record<ChatMessageStatus, () => JSX.Element> = {
  pending: () => <><circle cx="8" cy="8" r="5.5" /><path d="M8 5v3.2l2 1.3" /></>,
  sent: () => <path d="M3.5 8.5l3 3 6-6.5" />,
  delivered: () => <><path d="M1.5 8.5l3 3 6-6.5" /><path d="M7.5 11.5l6-6.5" /></>,
  failed: () => <><circle cx="8" cy="8" r="5.5" /><path d="M8 5v3.5" /><path d="M8 11h.01" /></>,
};

// the delivery state of an outgoing message, in the gutter lane under the avatar or next to the time.
function ChatMessageStatusIcon(props: { status: ChatMessageStatus }) {
  const t = useT();
  const label = () => t(`chat-${props.status}`);
  return (
    <span class="hx-chat-messages__status" data-status={props.status} title={label()}>
      <svg class="hx-chat-messages__status-icon" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
        {STATUS_ICONS[props.status]()}
      </svg>
      <span class="hx-chat-messages__status-label">{label()}</span>
    </span>
  );
}

export function ChatDayLabel(props: { day: Pick<ChatMessageDay, "date" | "label"> }) {
  const date = useDateFormatter();
  return <h4 class="hx-chat-messages__day-label"><time dateTime={props.day.date}>{date(props.day.date, "day") || props.day.label}</time></h4>;
}
