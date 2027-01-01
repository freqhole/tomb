import { createEffect, createMemo, createSignal, For, on, onCleanup, Show, untrack, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";
import { joinClasses } from "../../join-classes.js";
import { avatarColor } from "../../people/avatar-accent.js";
import { avatarStackNames, MemberAvatarStack, memberInitial } from "../../people/member-avatar-stack.jsx";
import { PersonProfileRef } from "../../people/person-profile-ref.jsx";
import { HxPresentationCard } from "../../presentation/presentation-card.jsx";
import { useDateFormatter, useT } from "../../i18n/context.jsx";
import type { PersonView } from "../../../../panel/view-models/add-friend.js";
import { ChatReactionRow } from "../reactions/reaction-row.jsx";
import type { ChatMessage, ChatMessageActions, ChatMessageDay, ChatMessageStatus, ChatReactionOption, ChatReader } from "../types.js";
import {
  ChatDeleteConfirm,
  ChatMessageActionBar,
  chatMessageGestures,
  chatMessageMenuItems,
  createChatMessageMenu,
} from "./message-actions.jsx";
import { ChatQuote } from "./reply-quote.jsx";

// how long the newest message's sent or delivered check stays before it fades.
export const CHAT_STATUS_FADE_MS = 5000;

// pointer and context menu events on a message row, so a host overlay can anchor to the row element.
export type ChatMessagePointerEvent = PointerEvent | MouseEvent;

export interface ChatMessageRowOptions {
  self?: PersonView;
  // replaces the default initials avatar in the gutter of the first message of a run.
  avatar?: (message: ChatMessage) => JSX.Element;
  showReactions?: boolean;
  reactionOptions?: readonly ChatReactionOption[];
  onReact?(messageId: string, key: string): void;
  onUnreact?(messageId: string, key: string): void;
  // reply, copy, edit and delete: the hover bar, the row menu (right click, long press, context menu key).
  actions?: ChatMessageActions;
  // text next to the read receipt avatars.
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
  // group threads: who the newest own message reached and has not read yet; empty when everyone read it.
  deliveredTo?: readonly ChatReader[];
  // the newest own message: the only one whose sent or delivered check shows (and then fades).
  newestOwn?: boolean;
  // the thread's shared reaction overlay; adds "react" to the bar and the menu.
  onOpenReactions?(messageId: string, anchor: HTMLElement, trigger: HTMLElement): void;
  // set when the quoted message is loaded.
  onJumpTo?(messageId: string): void;
  // the target of a jump: scrolled to, focused and highlighted.
  flash?: boolean;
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
  const name = () => (message.direction === "own" ? props.self?.name ?? t("chat-you") : message.sender);
  const names = (prefix: "chat-read-by" | "chat-delivered-to" | "chat-held-by", [first, second, ...more]: readonly { name: string }[]) => !second
    ? t(prefix, { name: first.name })
    : more.length
      ? t(`${prefix}-more`, { first: first.name, second: second.name, more: more.length })
      : t(`${prefix}-two`, { first: first.name, second: second.name });
  // called again only when the host passes a different function; the extras track the message themselves.
  const extras = createMemo(() => {
    const render = props.renderExtras;
    return render && untrack(() => render(message));
  });
  // failed (it carries retry), discarded and pending show on any row; sent and delivered only on the newest, then fade.
  const status = (): IndicatorStatus | undefined => {
    const current = message.direction === "own" ? message.status : undefined;
    return current === "failed" || current === "discarded" || current === "pending" || props.newestOwn ? current : undefined;
  };
  const [settled, setSettled] = createSignal(false);
  createEffect(on(status, current => {
    setSettled(false);
    if (current !== "sent" && current !== "delivered") return;
    const timer = setTimeout(() => setSettled(true), CHAT_STATUS_FADE_MS);
    onCleanup(() => clearTimeout(timer));
  }));
  // one receipt row: delivered (muted) first, then read; a read implies delivery.
  const receipt = createMemo(() => {
    const read = props.readers ?? [];
    const delivered = props.deliveredTo ?? [];
    if (!read.length && !delivered.length) return undefined;
    const everyone = !!props.deliveredTo && !delivered.length;
    const readLabel = everyone ? t("chat-read-by-everyone") : read.length ? t("chat-read-by", { name: avatarStackNames(read) }) : "";
    const deliveredLabel = delivered.length ? t("chat-delivered-to", { name: avatarStackNames(delivered) }) : "";
    return {
      kind: read.length ? "read" as const : "delivered" as const,
      label: everyone ? readLabel : read.length ? names("chat-read-by", read) : names("chat-delivered-to", delivered),
      title: [readLabel, deliveredLabel].filter(Boolean).join(" · "),
      members: [
        ...delivered.map(member => ({ ...member, muted: true, title: t("chat-delivered-to", { name: member.name }) })),
        ...read.map(member => ({ ...member, title: t("chat-read-by", { name: member.name }) })),
      ],
    };
  });
  // relay apps hold it for members who are offline; the host drops a relay once everyone it held for has it.
  const heldBy = () => {
    if (message.direction !== "own" || message.status === "pending" || message.status === "failed" || message.status === "discarded") return undefined;
    return message.heldBy?.length ? message.heldBy : undefined;
  };
  // held, delivered and read share one line, held first since it is the furthest from read.
  const receiptRow = createMemo(() => {
    const held = heldBy();
    const row = receipt();
    if (!held && !row) return undefined;
    const heldLabel = held ? names("chat-held-by", held) : "";
    return { kind: row?.kind ?? "held" as const, held, row, label: [row?.label, heldLabel].filter(Boolean).join(" · ") };
  });
  let element: HTMLElement | undefined;
  const menu = createChatMessageMenu();
  const [confirming, setConfirming] = createSignal(false);
  const react = () => {
    const open = props.onOpenReactions;
    return open && props.onReact && !message.deleted
      ? (trigger: HTMLElement) => element && open(message.id, element, trigger)
      : undefined;
  };
  const reply = () => {
    const onReply = props.actions?.onReply;
    return onReply && !message.deleted ? () => onReply(props.message) : undefined;
  };
  const items = createMemo(() => {
    const open = react();
    return chatMessageMenuItems(props.message, props.actions, t, {
      react: open && (() => element && open(element)),
      requestDelete: () => setConfirming(true),
    });
  });
  const gestures = chatMessageGestures(menu, () => items().length > 0);
  createEffect(on(() => props.flash, flash => {
    if (!flash || !element) return;
    element.scrollIntoView?.({ block: "center" });
    element.focus({ preventScroll: true });
  }));
  const pointer = (event: ChatMessagePointerEvent) => {
    if (event.type === "pointerdown" && "pointerType" in event && event.pointerType === "touch"
      && event.target instanceof Element && !event.target.closest("button, a, input, textarea, select, [contenteditable]")) {
      element?.focus({ preventScroll: true });
    }
    if (element) props.onMessagePointer?.(props.message, element, event);
  };
  return (
    <Dynamic
      component={props.element}
      ref={(el: HTMLElement) => {
        element = el;
        el.addEventListener("click", gestures.onClickCapture, true);
      }}
      class="hx-chat-messages__message"
      data-message-id={message.id}
      data-direction={message.direction}
      data-continued={props.continued ? "true" : undefined}
      data-deleted={message.deleted ? "true" : undefined}
      data-flash={props.flash ? "true" : undefined}
      data-actions={items().length > 0 ? "true" : undefined}
      tabIndex={-1}
      onPointerDown={(event: PointerEvent) => {
        pointer(event);
        gestures.onPointerDown(event);
      }}
      onPointerMove={(event: PointerEvent) => {
        pointer(event);
        gestures.onPointerMove(event);
      }}
      onPointerUp={(event: PointerEvent) => {
        pointer(event);
        gestures.onPointerUp();
      }}
      onPointerCancel={(event: PointerEvent) => {
        pointer(event);
        gestures.onPointerCancel();
      }}
      onPointerLeave={gestures.onPointerLeave}
      onContextMenu={(event: MouseEvent) => {
        gestures.onContextMenu(event);
        pointer(event);
      }}
      onKeyDown={gestures.onKeyDown}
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
              <Show when={message.direction === "own" && props.self} fallback={
                <Show when={message.direction === "theirs" && message.authorId} fallback={
                  <span class={joinClasses("hx-avatar", avatarColor({ id: name(), accent: message.accent }).class)}
                    style={avatarColor({ id: name(), accent: message.accent }).style} aria-hidden="true">
                    {memberInitial(name())}
                  </span>
                }>
                  {author => <PersonProfileRef avatarOnly person={{ id: author(), name: name(), accent: message.accent }} />}
                </Show>
              }>
                {self => <HxPresentationCard card={self()} avatarOnly />}
              </Show>
            }
          >
            {avatar => {
              const render = avatar();
              return untrack(() => render(message));
            }}
          </Show>
        </Show>
        <Show when={status()}>
          {current => <ChatMessageStatusIcon status={current()} settled={settled()} />}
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
        <Show when={message.reply && !message.deleted ? message.reply : undefined}>
          {quote => <ChatQuote quote={quote()} onJump={props.onJumpTo} />}
        </Show>
        <Show when={!message.deleted} fallback={<p class="hx-chat-messages__text" data-deleted="true">{t("chat-deleted")}</p>}>
          <p class="hx-chat-messages__text">
            {message.text}
            <Show when={message.edited}>
              {edited => <>{" "}<span class="hx-chat-messages__edited" title={t("chat-edited-count", { count: edited().count })}>{t("chat-edited")}</span></>}
            </Show>
          </p>
          {extras()}
          <Show when={props.showReactions}>
            <ChatReactionRow
              messageId={message.id}
              reactions={message.reactions}
              options={props.reactionOptions}
              onReact={props.onReact}
              onUnreact={props.onUnreact}
              onOpenPicker={props.onOpenReactions}
            />
          </Show>
        </Show>
        <Show when={confirming()}>
          <ChatDeleteConfirm
            own={message.direction === "own"}
            onDelete={scope => {
              setConfirming(false);
              props.actions?.onDelete?.(props.message, scope);
            }}
            onCancel={() => {
              setConfirming(false);
              element?.focus({ preventScroll: true });
            }}
          />
        </Show>
      </div>
      <Show when={items().length > 0 || reply()}>
        <ChatMessageActionBar message={props.message} items={items()} menu={menu} onReact={react()} onReply={reply()} />
      </Show>
      <Show when={receiptRow()}>
        {line => (
          <div class="hx-chat-messages__readers" data-receipt={line().kind}>
            <Show when={props.showReaderNames}>
              <span>{line().label}</span>
            </Show>
            <Show when={line().held}>
              {held => (
                <span class="hx-chat-messages__held" role="img" aria-label={t("chat-held-by", { name: avatarStackNames(held()) })} title={t("chat-held-by", { name: avatarStackNames(held()) })}>
                  <svg class="hx-chat-messages__held-arrow" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M2.5 8h10" /><path d="M9 4.5L12.5 8 9 11.5" />
                  </svg>
                  <For each={held()}>
                    {app => <HxPresentationCard avatarOnly card={{ id: app.id, name: app.name, picture: app.icon }} classes={{ avatar: "hx-chat-messages__held-avatar" }} />}
                  </For>
                </span>
              )}
            </Show>
            <Show when={line().row}>
              {row => <MemberAvatarStack members={row().members} size="sm" max={5} ring={false} title={row().title} />}
            </Show>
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
type IndicatorStatus = ChatMessageStatus;

const STATUS_ICONS: Record<IndicatorStatus, () => JSX.Element> = {
  pending: () => <><circle cx="8" cy="8" r="5.5" /><path d="M8 5v3.2l2 1.3" /></>,
  sent: () => <path d="M3.5 8.5l3 3 6-6.5" />,
  delivered: () => <><path d="M1.5 8.5l3 3 6-6.5" /><path d="M7.5 11.5l6-6.5" /></>,
  failed: () => <><circle cx="8" cy="8" r="5.5" /><path d="M8 5v3.5" /><path d="M8 11h.01" /></>,
  discarded: () => <><circle cx="8" cy="8" r="5.5" /><path d="M4.2 11.8l7.6-7.6" /></>,
};

// the delivery state of an outgoing message, in the gutter lane under the avatar or next to the time.
function ChatMessageStatusIcon(props: { status: IndicatorStatus; settled?: boolean }) {
  const t = useT();
  const label = () => t(`chat-${props.status}`);
  return (
    <span class="hx-chat-messages__status" data-status={props.status} data-settled={props.settled ? "true" : undefined} title={label()}>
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
