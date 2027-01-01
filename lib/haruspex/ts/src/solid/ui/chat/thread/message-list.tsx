import { createMemo, For, Show } from "solid-js";
import { joinClasses } from "../../join-classes.js";
import { EmptyState } from "../../shared/empty-state.jsx";
import { useT } from "../../i18n/context.jsx";
import { createReactionLayer, type ChatReactionLayerOptions } from "../reactions/reaction-layer.jsx";
import type { ChatMessageDay } from "../types.js";
import { DEFAULT_CHAT_GROUP_WINDOW_MS, groupMessages } from "./group-messages.js";
import { ChatDayLabel, ChatMessageRow, type ChatMessageRowOptions } from "./message-row.jsx";
import { createFlash, flattenMessageDays, newestOwnId, placeDelivery, placeReadReceipts } from "./thread-logic.js";

export type { ChatMessage, ChatMessageDay, ChatMessageStatus } from "../types.js";
export type { ChatMessagePointerEvent } from "./message-row.jsx";

export interface ChatMessageListProps extends ChatMessageRowOptions, ChatReactionLayerOptions {
  groups: readonly ChatMessageDay[];
  // consecutive messages from one author within this window collapse their avatar and name; 0 turns it off.
  groupWindowMs?: number;
  // the "new" line is drawn before this message, with this label.
  unreadBeforeId?: string;
  unreadLabel?: string;
  class?: string;
}

export function ChatMessageList(props: ChatMessageListProps) {
  const t = useT();
  const messages = createMemo(() => flattenMessageDays(props.groups).filter(message => !message.notice));
  const receipts = createMemo(() => placeReadReceipts(messages()));
  const delivery = createMemo(() => placeDelivery(messages()));
  const newestOwn = createMemo(() => newestOwnId(messages()));
  const loaded = createMemo(() => new Set(messages().map(message => message.id)));
  const reactions = createReactionLayer(props, messages);
  const jump = createFlash();
  return (
    <section class={joinClasses("hx-chat-messages", props.class)} aria-label={t("chat-messages")}>
      <For each={props.groups} fallback={<EmptyState title={t("chat-no-messages")} />}>
        {group => {
          const grouped = createMemo(() => groupMessages(group.messages, props.groupWindowMs ?? DEFAULT_CHAT_GROUP_WINDOW_MS));
          return (
            <div class="hx-chat-messages__day">
              <ChatDayLabel day={group} />
              <ol role="list">
                <For each={group.messages}>
                  {(message, index) => (
                    <>
                      <Show when={props.unreadBeforeId === message.id}>
                        <li class="hx-chat-messages__unread">{props.unreadLabel}</li>
                      </Show>
                      <Show when={message.notice} fallback={<ChatMessageRow
                        {...props}
                        element="li"
                        message={message}
                        continued={(grouped()[index()]?.continued ?? false) && props.unreadBeforeId !== message.id}
                        sameMinute={(grouped()[index()]?.sameMinute ?? false) && props.unreadBeforeId !== message.id}
                        readers={receipts().get(message.id)}
                        deliveredTo={delivery()?.id === message.id ? delivery()?.to : undefined}
                        newestOwn={newestOwn() === message.id}
                        onOpenReactions={reactions.open()}
                        onJumpTo={message.reply && loaded().has(message.reply.id) ? jump.flash : undefined}
                        flash={jump.id() === message.id}
                      />}>
                        {notice => <li class="hx-chat-messages__notice" role="note">
                          {t(notice() === "ended" ? "chat-friendship-ended" : "chat-friendship-again")}
                        </li>}
                      </Show>
                    </>
                  )}
                </For>
              </ol>
            </div>
          );
        }}
      </For>
      {reactions.layer()}
    </section>
  );
}
