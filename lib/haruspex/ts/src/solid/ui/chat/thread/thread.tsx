import { createEffect, createMemo, createSignal, on, onCleanup, Show, untrack } from "solid-js";
import { joinClasses } from "../../join-classes.js";
import { useT } from "../../i18n/context.jsx";
import { EmptyState } from "../../shared/empty-state.jsx";
import type { ListSource } from "../../list/source.js";
import { ThreadList, type ThreadListControls, type ThreadStart } from "../../list/thread-list.jsx";
import { createReactionLayer } from "../reactions/reaction-layer.jsx";
import type { ChatMessage } from "../types.js";
import { DEFAULT_CHAT_GROUP_WINDOW_MS, groupMessages } from "./group-messages.js";
import type { ChatMessageListProps } from "./message-list.jsx";
import { ChatDayLabel, ChatMessageRow } from "./message-row.jsx";
import {
  countAppended,
  createFlash,
  DEFAULT_CHAT_UNREAD_DISMISS_MS,
  findUnreadDividerId,
  flattenMessageDays,
  newestOwnId,
  placeDelivery,
  placeReadReceipts,
} from "./thread-logic.js";

export interface ChatThreadProps extends Omit<ChatMessageListProps, "unreadBeforeId" | "unreadLabel" | "class"> {
  // scroll position, the "new" line and paging state reset when this changes.
  conversationId: string;
  hasOlder: boolean;
  loadingOlder: boolean;
  // called when the reader nears the top, there is more history and nothing is loading.
  onLoadOlder(): void;
  // the stored last-read message; read when a conversation opens.
  lastReadId?: string;
  // called with the latest message id once the reader has reached the bottom.
  onReadUpTo?(messageId: string): void;
  // restored when the conversation opens; wins over the "new" line and the bottom.
  savedScrollTop?: number;
  onScrollPositionChange?(conversationId: string, scrollTop: number): void;
  topThreshold?: number;
  bottomThreshold?: number;
  // how long the reader stays at the bottom before the "new" line fades.
  unreadDismissMs?: number;
  class?: string;
}

interface ChatThreadEntry {
  message: ChatMessage;
  // set on the first message of a day.
  day?: { date: string; label: string };
  continued: boolean;
  sameMinute: boolean;
  unread: boolean;
  // the space above the entry: a new run of messages or a new day.
  gap?: "run" | "day";
}

/*
 * a virtualized ChatMessageList: one row per message, newest at the bottom.
 *
 * opening a conversation: restore `savedScrollTop` when given, else put the "new" line at the top, else go to
 * the latest message.
 *
 * reading: once the reader reaches the bottom, onReadUpTo gets the latest id and, after `unreadDismissMs` at the
 * bottom, the "new" line fades in place (the marker moves to the latest message). scrolling away cancels the fade.
 *
 * new messages while reading: at the bottom, the thread follows them, reports them read and collapses the line
 * at once. scrolled up, the view stays put, the "new" line stays (or appears before the first arrival from
 * someone else once the old line has collapsed) and the jump button counts the arrivals. a message you send
 * always brings you to the bottom.
 *
 * paging: near the top, onLoadOlder asks for older messages; when they are prepended the visible message stays
 * where it was, as it does when a message above it changes height (a late image).
 */
export function ChatThread(props: ChatThreadProps) {
  return (
    <Show when={props.conversationId} keyed>
      {conversationId => <Conversation {...props} conversationId={conversationId} />}
    </Show>
  );
}

function Conversation(props: ChatThreadProps) {
  const t = useT();
  const messages = createMemo(() => flattenMessageDays(props.groups));
  const lastId = () => messages().at(-1)?.id;
  const [marker, setMarker] = createSignal<string | undefined>(untrack(() => props.lastReadId));
  const [atEnd, setAtEnd] = createSignal(false);
  const unreadBeforeId = createMemo(() => findUnreadDividerId(messages(), marker()));
  const [lastDivider, setLastDivider] = createSignal<string | undefined>(unreadBeforeId());
  createEffect(() => {
    const unread = unreadBeforeId();
    if (unread !== undefined) setLastDivider(unread);
  });
  const dividerId = () => unreadBeforeId() ?? lastDivider();
  const receipts = createMemo(() => placeReadReceipts(messages()));
  const delivery = createMemo(() => placeDelivery(messages()));
  const newestOwn = createMemo(() => newestOwnId(messages()));
  const loaded = createMemo(() => new Set(messages().map(message => message.id)));
  const reactions = createReactionLayer(props, messages);
  const jump = createFlash();
  let controls: ThreadListControls | undefined;
  const jumpTo = (id: string) => {
    if (controls?.scrollToKey(id)) jump.flash(id);
  };

  const entries = createMemo(() => {
    const unread = dividerId();
    const window = props.groupWindowMs ?? DEFAULT_CHAT_GROUP_WINDOW_MS;
    return props.groups.flatMap((group, groupIndex) => groupMessages(group.messages, window).map(({ message, continued, sameMinute }, index): ChatThreadEntry => {
      const first = index === 0;
      const isUnread = message.id === unread;
      return {
        message,
        day: first ? { date: group.date, label: group.label } : undefined,
        continued: continued && !isUnread,
        sameMinute: sameMinute && !isUnread,
        unread: isUnread,
        gap: first ? (groupIndex > 0 ? "day" : undefined) : continued && !isUnread ? undefined : "run",
      };
    }));
  });
  const newest = createMemo(() => entries().slice().reverse());

  let dismissTimer: ReturnType<typeof setTimeout> | undefined;
  const clearDismiss = () => {
    if (dismissTimer !== undefined) clearTimeout(dismissTimer);
    dismissTimer = undefined;
  };
  onCleanup(clearDismiss);
  const collapseUnread = () => {
    clearDismiss();
    setMarker(lastId());
  };

  let reportedReadId: string | undefined;
  const reportRead = () => {
    const id = lastId();
    if (id === undefined || id === reportedReadId) return;
    reportedReadId = id;
    if (id !== props.lastReadId) props.onReadUpTo?.(id);
  };

  // a marker that arrives after the conversation opened still places the line.
  createEffect(on(() => props.lastReadId, id => {
    if (id !== undefined && untrack(marker) === undefined) setMarker(id);
  }, { defer: true }));

  createEffect(() => {
    if (!atEnd()) return clearDismiss();
    reportRead();
    if (unreadBeforeId() !== undefined && dismissTimer === undefined) {
      dismissTimer = setTimeout(collapseUnread, props.unreadDismissMs ?? DEFAULT_CHAT_UNREAD_DISMISS_MS);
    }
  });

  // arrivals while at the bottom, or your own, are read at once.
  let previousLastId = untrack(lastId);
  createEffect(on(messages, list => {
    const appended = countAppended(list, previousLastId);
    previousLastId = lastId();
    if (appended > 0 && (untrack(atEnd) || list.at(-1)?.direction === "own")) collapseUnread();
  }, { defer: true }));

  const source: ListSource<ChatThreadEntry> = {
    items: newest,
    hasMore: direction => direction === "end" && props.hasOlder,
    loadMore: async () => props.onLoadOlder(),
    status: () => (props.loadingOlder ? "loading" : "idle"),
  };

  const startAt = untrack((): ThreadStart | undefined => {
    if (props.savedScrollTop !== undefined) return { offset: props.savedScrollTop };
    const unread = unreadBeforeId();
    return unread === undefined ? undefined : { key: unread };
  });

  return (<>
    <ThreadList
      class={joinClasses("hx-chat-thread", props.class)}
      source={source}
      key={entry => entry.message.id}
      label={t("chat-history")}
      listLabel={t("chat-messages")}
      empty={<EmptyState title={t("chat-no-messages")} />}
      startAt={startAt}
      follows={entry => entry.message.direction === "own"}
      counts={entry => entry.message.direction === "theirs"}
      threshold={props.topThreshold}
      endThreshold={props.bottomThreshold}
      onEndChange={setAtEnd}
      onOffsetChange={offset => props.onScrollPositionChange?.(props.conversationId, offset)}
      controls={value => (controls = value)}
    >
      {entry => (
        <div class="hx-chat-thread__entry" data-gap={entry().gap}>
          <Show when={entry().day}>{day => <ChatDayLabel day={day()} />}</Show>
          <Show when={entry().unread}>
            <div class="hx-chat-messages__unread" data-dismissed={unreadBeforeId() !== entry().message.id ? "true" : undefined}
              aria-hidden={unreadBeforeId() !== entry().message.id ? "true" : undefined}>{t("chat-unread")}</div>
          </Show>
          <ChatMessageRow
            {...props}
            element="div"
            message={entry().message}
            continued={entry().continued}
            sameMinute={entry().sameMinute}
            readers={receipts().get(entry().message.id)}
            deliveredTo={delivery()?.id === entry().message.id ? delivery()?.to : undefined}
            newestOwn={newestOwn() === entry().message.id}
            onOpenReactions={reactions.open()}
            onJumpTo={entry().message.reply && loaded().has(entry().message.reply!.id) ? jumpTo : undefined}
            flash={jump.id() === entry().message.id}
          />
        </div>
      )}
    </ThreadList>
    {reactions.layer()}
  </>);
}
