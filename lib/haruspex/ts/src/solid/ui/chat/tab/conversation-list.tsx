import { createMemo, createSignal, Show, untrack, useContext, type JSX } from "solid-js";
import { useDateFormatter, useT } from "../../i18n/context.jsx";
import { joinClasses } from "../../join-classes.js";
import { memorySource } from "../../list/source.js";
import { VirtualList } from "../../list/virtual-list.jsx";
import { Row } from "../../patterns/row/index.jsx";
import { SearchField } from "../../patterns/search-field/index.jsx";
import { PersonProfileRef } from "../../people/person-profile-ref.jsx";
import { BadgeCount, Button, IconButton, PrimitiveEmptyState } from "../../primitives/index.js";
import { HxPresentationCard } from "../../presentation/index.js";
import { activateRow } from "../../patterns/row/activate-row.js";
import { WorkspaceLayout } from "../../social-panel/workspace-layout.jsx";
import type { ChatConversation } from "../types.js";

export interface ChatConversationListProps {
  conversations: readonly ChatConversation[];
  // a row click opens the conversation.
  onOpen(conversationId: string): void;
  onOpenPerson?: (id: string) => void;
  selectedId?: string;
  // starts a new conversation; shown as the accent `+` beside the search field.
  onNew?: () => void;
  /** replaces chat rows with searchable content while retaining the search control. */
  picker?: { active: boolean; onCancel: () => void; render: (query: string) => JSX.Element };
  // how many rows each step of the incremental list reveals; read once.
  chunk?: number;
  class?: string;
}

const byActivity = (a: ChatConversation, b: ChatConversation) =>
  (b.lastActivityAt ?? -Infinity) - (a.lastActivityAt ?? -Infinity) || a.name.localeCompare(b.name);

/** people and groups, most recent first, with the latest message, its time and the unread count; a row opens the thread. */
export function ChatConversationList(props: ChatConversationListProps) {
  const t = useT();
  const layout = useContext(WorkspaceLayout);
  const date = useDateFormatter();
  const [query, setQuery] = createSignal("");
  let chatQuery = "";
  const start = () => {
    chatQuery = query();
    setQuery("");
    props.onNew?.();
  };
  const cancel = () => {
    setQuery(chatQuery);
    props.picker?.onCancel();
  };
  const rows = createMemo(() => {
    const needle = (layout?.wide() ? layout.query?.() ?? "" : query()).trim().toLocaleLowerCase();
    const matches = (text?: string) => text?.toLocaleLowerCase().includes(needle);
    return props.conversations
      .filter((item) => !needle || matches(item.name) || matches(item.lastMessage))
      .sort(byActivity);
  });
  const source = memorySource(rows, { chunk: untrack(() => props.chunk) });
  return (
    <section
      class={joinClasses("hx-chat-conversations", props.class)}
      aria-label={t("chat-conversations")}
      onKeyDown={event => {
        if (props.picker?.active && event.key === "Escape") {
          event.preventDefault();
          cancel();
        }
      }}
    >
      <Show when={!layout?.wide() && (props.conversations.length > 0 || props.picker?.active)}>
        <SearchField
          value={query()}
          onValueChange={setQuery}
          label={t(props.picker?.active ? "friends-list-search" : "chat-conversations-search")}
          action={props.onNew && <IconButton variant="primary" icon={props.picker?.active ? "close" : "plus"}
            label={t(props.picker?.active ? "chat-conversations-back" : "chat-conversations-new")}
            onClick={() => props.picker?.active ? cancel() : start()} />}
        />
      </Show>
      <Show when={!props.picker?.active} fallback={props.picker?.render(query())}>
      <Show
        when={props.conversations.length > 0}
        fallback={
          <PrimitiveEmptyState
            level={3}
            heading={t("chat-conversations-empty")}
            detail={t("chat-conversations-empty-detail")}
            action={!layout?.wide() && props.onNew && <Button variant="primary" onClick={start}>{t("chat-conversations-start")}</Button>}
          />
        }
      >
        <div onKeyDown={activateRow}>
          <VirtualList
            source={source}
            key={(item) => item.id}
            label={t("chat-conversations")}
            estimateSize={56}
            empty={<PrimitiveEmptyState level={3} heading={t("chat-conversations-no-match")} />}
          >
            {(row) => {
              const time = createMemo(() => {
                const at = row().lastActivityAt;
                if (at === undefined) return;
                const label = date(at);
                if (label) return <time dateTime={new Date(at).toISOString()}>{label}</time>;
              });
              const unread = () => row().unread ?? 0;
              const personId = () => row().personId ?? row().id;
              return (
                <Row
                  class="hx-chat-conversation"
                  tabIndex={-1}
                  selected={props.selectedId === row().id}
                  actions={{ primary: () => props.onOpen(row().id) }}
                  leading={row().kind === "group" ? <HxPresentationCard card={row()} avatarOnly />
                    : <PersonProfileRef person={{ ...row(), id: personId() }} presence={row().presence} avatarOnly
                      onOpenPerson={props.onOpenPerson ? () => props.onOpenPerson?.(personId()) : undefined} />}
                  title={
                    <>
                      <span class="hx-chat-conversation__name">{row().name}</span>
                      <Show when={unread() > 0}>
                        <span data-visually-hidden>
                          {t("chat-conversations-unread", { count: unread() })}
                        </span>
                      </Show>
                    </>
                  }
                  subtitle={row().lastMessage}
                  meta={<><Show when={row().muted}><span>{t("chat-muted")}</span></Show>{time()}</>}
                  trailing={
                    unread() > 0 && (
                      <span aria-hidden="true">
                        <BadgeCount count={unread()} offset="none">
                          {null}
                        </BadgeCount>
                      </span>
                    )
                  }
                />
              );
            }}
          </VirtualList>
        </div>
      </Show>
      </Show>
    </section>
  );
}
