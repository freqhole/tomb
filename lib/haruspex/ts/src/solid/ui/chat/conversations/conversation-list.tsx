import { createMemo, createSignal, Show, untrack } from "solid-js";
import { joinClasses } from "../../join-classes.js";
import { useDateFormatter, useT } from "../../i18n/context.jsx";
import { memorySource } from "../../list/source.js";
import { VirtualList } from "../../list/virtual-list.jsx";
import { ListSearch } from "../../list-tools/list-search.jsx";
import { HxPresentationCard } from "../../presentation/index.js";
import { EmptyState } from "../../shared/empty-state.jsx";
import { activateRow } from "../../shared/open-row.jsx";
import type { ChatConversation } from "../types.js";

export interface ChatConversationListProps {
  conversations: readonly ChatConversation[];
  // a row click opens the conversation.
  onOpen(conversationId: string): void;
  selectedId?: string;
  // how many rows each step of the incremental list reveals; read once.
  chunk?: number;
  class?: string;
}

const byActivity = (a: ChatConversation, b: ChatConversation) =>
  (b.lastActivityAt ?? -Infinity) - (a.lastActivityAt ?? -Infinity) || a.name.localeCompare(b.name);

/** people and groups, most recent first, with the latest message, its time and the unread count; a row opens the thread. */
export function ChatConversationList(props: ChatConversationListProps) {
  const t = useT();
  const date = useDateFormatter();
  const [query, setQuery] = createSignal("");
  const rows = createMemo(() => {
    const needle = query().trim().toLocaleLowerCase();
    return props.conversations
      .filter(item => !needle || [item.name, item.lastMessage].some(text => text?.toLocaleLowerCase().includes(needle)))
      .sort(byActivity);
  });
  const source = memorySource(rows, { chunk: untrack(() => props.chunk) });
  return (
    <section class={joinClasses("hx-chat-conversations", props.class)} aria-label={t("chat-conversations")}>
      <Show when={props.conversations.length > 0}
        fallback={<EmptyState title={t("chat-conversations-empty")} detail={t("chat-conversations-empty-detail")} />}>
        <ListSearch value={query()} onInput={setQuery} label={t("chat-conversations-search")} />
        <div onKeyDown={activateRow}>
          <VirtualList source={source} key={item => item.id} label={t("chat-conversations")}
            estimateSize={56} empty={<EmptyState title={t("chat-conversations-no-match")} />}>
            {row => {
              const when = () => row().lastActivityAt === undefined ? "" : date(row().lastActivityAt ?? 0);
              return (
                <button type="button" class="hx-chat-conversation" data-kind={row().kind} tabIndex={-1}
                  aria-current={props.selectedId === row().id ? "true" : undefined} onClick={() => props.onOpen(row().id)}>
                  <HxPresentationCard card={{ ...row(), bio: row().lastMessage ?? "" }} presence={row().presence} class="hx-chat-conversation__card" />
                  <span class="hx-chat-conversation__trail">
                    <Show when={when()}>
                      <time class="hx-chat-conversation__time" dateTime={new Date(row().lastActivityAt ?? 0).toISOString()}>{when()}</time>
                    </Show>
                    <Show when={row().unread}>
                      {count => (
                        <span class="hx-chat-conversation__unread">
                          <span aria-hidden="true">{count()}</span>
                          <span class="hx-chat-conversation__unread-text">{t("chat-conversations-unread", { count: count() })}</span>
                        </span>
                      )}
                    </Show>
                  </span>
                </button>
              );
            }}
          </VirtualList>
        </div>
      </Show>
    </section>
  );
}
