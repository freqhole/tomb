import { createEffect, createMemo, createSignal, on, onCleanup, Show, splitProps, untrack } from "solid-js";
import { joinClasses } from "../../join-classes.js";
import { ChatMessageList, type ChatMessageListKey, type ChatMessageListProps } from "./message-list.jsx";
import {
  anchoredScrollTop,
  countAppended,
  DEFAULT_CHAT_THREAD_BOTTOM_THRESHOLD_PX,
  DEFAULT_CHAT_TOP_THRESHOLD_PX,
  DEFAULT_CHAT_UNREAD_DISMISS_MS,
  distanceFromBottom,
  findUnreadDividerId,
  flattenMessageDays,
  isNearTop,
  pickScrollAnchor,
  showsJumpToLatest,
  type ChatRowBox,
  type ChatScrollAnchor,
} from "./thread-logic.js";

export type ChatThreadKey =
  | ChatMessageListKey
  | "history"
  | "unread"
  | "loading-older"
  | "start"
  | "jump-to-latest";

// `count` is set for "jump-to-latest": messages that arrived while the reader was scrolled up (0 when none).
export interface ChatThreadValues {
  count?: number;
}

export interface ChatThreadProps extends Omit<ChatMessageListProps, "translate" | "unreadBeforeId" | "unreadLabel" | "class"> {
  // scroll position, the "new" line and paging state reset when this changes.
  conversationId: string;
  translate: (key: ChatThreadKey, values?: ChatThreadValues) => string;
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
  // how long the reader stays at the bottom before the "new" line collapses.
  unreadDismissMs?: number;
  class?: string;
}

/*
 * opening a conversation: restore `savedScrollTop` when given, else scroll so the "new" line sits at the top,
 * else go to the latest message.
 *
 * reading: once the reader reaches the bottom, onReadUpTo gets the latest id and, after `unreadDismissMs` at the
 * bottom, the "new" line collapses (the marker moves to the latest message). scrolling away cancels the collapse.
 *
 * new messages while reading: at the bottom, the thread follows them, reports them read and collapses the line
 * at once. scrolled up, the view stays put, the "new" line stays (or appears before the first arrival from
 * someone else once the old line has collapsed) and the jump button counts the arrivals. a message you send
 * always brings you to the bottom.
 *
 * paging: near the top, the first visible message is remembered with its offset; after older messages are
 * prepended the scroll position is moved so that message stays exactly where it was.
 */
export function ChatThread(props: ChatThreadProps) {
  let viewport: HTMLDivElement | undefined;
  const messages = createMemo(() => flattenMessageDays(props.groups));
  const lastId = () => messages().at(-1)?.id;
  const firstId = () => messages()[0]?.id;

  const [marker, setMarker] = createSignal<string | undefined>(untrack(() => props.lastReadId));
  const [unseen, setUnseen] = createSignal(0);
  const [jump, setJump] = createSignal(false);
  const unreadBeforeId = createMemo(() => findUnreadDividerId(messages(), marker()));

  let positioned = false;
  let positionQueued = false;
  let atBottom = true;
  let previousLastId: string | undefined;
  let reportedReadId: string | undefined;
  let anchor: (ChatScrollAnchor & { firstId: string | undefined }) | undefined;
  let loadRequested = false;
  let dismissTimer: ReturnType<typeof setTimeout> | undefined;

  const clearDismiss = () => {
    if (dismissTimer !== undefined) clearTimeout(dismissTimer);
    dismissTimer = undefined;
  };
  onCleanup(clearDismiss);

  const relativeTop = (element: Element) => element.getBoundingClientRect().top - viewport!.getBoundingClientRect().top;
  const rowBoxes = (): ChatRowBox[] => Array.from(viewport!.querySelectorAll<HTMLElement>("[data-message-id]"), row => {
    const top = relativeTop(row);
    return { id: row.dataset.messageId ?? "", top, bottom: top + row.getBoundingClientRect().height };
  });
  const rowById = (id: string) => Array.from(viewport!.querySelectorAll<HTMLElement>("[data-message-id]")).find(row => row.dataset.messageId === id);
  const scrollToBottom = () => {
    if (viewport) viewport.scrollTop = viewport.scrollHeight;
    atBottom = true;
  };

  const reportRead = () => {
    const id = lastId();
    if (id === undefined || id === reportedReadId) return;
    reportedReadId = id;
    if (id !== props.lastReadId) props.onReadUpTo?.(id);
  };
  const collapseUnread = () => {
    clearDismiss();
    setMarker(lastId());
  };

  const maybeLoadOlder = () => {
    if (!viewport || !positioned || !props.hasOlder || props.loadingOlder || loadRequested) return;
    if (!isNearTop(viewport, props.topThreshold ?? DEFAULT_CHAT_TOP_THRESHOLD_PX)) return;
    const picked = pickScrollAnchor(rowBoxes());
    anchor = picked && { ...picked, firstId: firstId() };
    loadRequested = true;
    props.onLoadOlder();
  };

  // reacts to the current scroll position: read state, the "new" line timer, the jump button and paging.
  const sync = () => {
    if (!viewport) return;
    atBottom = distanceFromBottom(viewport) <= (props.bottomThreshold ?? DEFAULT_CHAT_THREAD_BOTTOM_THRESHOLD_PX);
    if (atBottom) {
      setUnseen(0);
      reportRead();
      if (unreadBeforeId() !== undefined && dismissTimer === undefined) {
        dismissTimer = setTimeout(collapseUnread, props.unreadDismissMs ?? DEFAULT_CHAT_UNREAD_DISMISS_MS);
      }
    } else {
      clearDismiss();
    }
    setJump(showsJumpToLatest(viewport, unseen()));
    maybeLoadOlder();
  };

  const position = () => {
    positionQueued = false;
    if (!viewport || positioned || messages().length === 0) return;
    positioned = true;
    const divider = viewport.querySelector(".hx-chat-messages__unread");
    if (props.savedScrollTop !== undefined) viewport.scrollTop = props.savedScrollTop;
    else if (divider) viewport.scrollTop += relativeTop(divider);
    else scrollToBottom();
    sync();
  };
  // waits for the "new" line of a fresh conversation to render before measuring.
  const schedulePosition = () => {
    if (positionQueued) return;
    positionQueued = true;
    queueMicrotask(position);
  };

  createEffect(on(() => props.conversationId, () => {
    clearDismiss();
    positioned = false;
    atBottom = true;
    anchor = undefined;
    loadRequested = false;
    reportedReadId = undefined;
    previousLastId = untrack(lastId);
    setUnseen(0);
    setJump(false);
    setMarker(untrack(() => props.lastReadId));
    schedulePosition();
  }));

  // a marker that arrives after the conversation opened still places the line.
  createEffect(on(() => props.lastReadId, id => {
    if (id !== undefined && untrack(marker) === undefined) setMarker(id);
  }, { defer: true }));

  createEffect(on(messages, list => {
    const appended = countAppended(list, previousLastId);
    const wasAtBottom = atBottom;
    previousLastId = lastId();
    if (!positioned) {
      schedulePosition();
      return;
    }
    if (anchor && anchor.firstId !== firstId()) {
      const row = rowById(anchor.id);
      if (viewport && row) viewport.scrollTop = anchoredScrollTop(viewport.scrollTop, relativeTop(row), anchor.offset);
      anchor = undefined;
      loadRequested = false;
    }
    if (appended > 0) {
      const arrivals = list.slice(-appended);
      if (wasAtBottom || arrivals.at(-1)?.direction === "own") {
        scrollToBottom();
        collapseUnread();
        setUnseen(0);
      } else {
        setUnseen(count => count + arrivals.filter(message => message.direction === "theirs").length);
      }
    }
    sync();
  }, { defer: true }));

  createEffect(on(() => props.loadingOlder, (loading, previous) => {
    if (loading || !previous) return;
    queueMicrotask(() => {
      anchor = undefined;
      loadRequested = false;
      sync();
    });
  }, { defer: true }));

  createEffect(on(() => props.hasOlder, () => queueMicrotask(maybeLoadOlder), { defer: true }));

  const [listProps] = splitProps(props, [
    "groups",
    "groupWindowMs",
    "avatar",
    "translateReactions",
    "reactionOptions",
    "onReact",
    "onUnreact",
    "translateReaders",
    "renderExtras",
    "onMessagePointer",
  ]);

  return (
    <div class={joinClasses("hx-chat-thread", props.class)}>
      <div
        ref={element => (viewport = element)}
        class="hx-chat-thread__viewport"
        role="region"
        aria-label={props.translate("history")}
        tabIndex={0}
        onScroll={event => {
          props.onScrollPositionChange?.(props.conversationId, event.currentTarget.scrollTop);
          sync();
        }}
      >
        <Show when={messages().length > 0}>
          <Show
            when={props.hasOlder}
            fallback={<p class="hx-chat-thread__edge" data-edge="start">{props.translate("start")}</p>}
          >
            <p class="hx-chat-thread__edge" data-edge="older" aria-live="polite">
              {props.loadingOlder ? props.translate("loading-older") : ""}
            </p>
          </Show>
        </Show>
        <ChatMessageList
          {...listProps}
          translate={key => props.translate(key)}
          unreadBeforeId={unreadBeforeId()}
          unreadLabel={props.translate("unread")}
        />
      </div>
      <Show when={jump()}>
        <button
          type="button"
          class="hx-chat-thread__jump"
          data-count={unseen() > 0 ? unseen() : undefined}
          onClick={() => {
            scrollToBottom();
            setUnseen(0);
            setJump(false);
            sync();
          }}
        >
          {props.translate("jump-to-latest", { count: unseen() })}
        </button>
      </Show>
    </div>
  );
}
