import { createSignal, createUniqueId, For, Show, useContext, type JSX } from "solid-js";
import { useT } from "../../i18n/context.jsx";
import { joinClasses } from "../../join-classes.js";
import { Screen } from "../../patterns/screen/index.jsx";
import { Menu } from "../../patterns/menu/index.jsx";
import { PersonProfileRef } from "../../people/person-profile-ref.jsx";
import { Button, Stack } from "../../primitives/index.js";
import { HxPresentationCard } from "../../presentation/index.js";
import { WorkspaceLayout } from "../../social-panel/workspace-layout.jsx";
import type { ChatConversation } from "../types.js";

export interface ChatConversationViewProps {
  conversation: ChatConversation;
  onBack(): void;
  // the thread, usually a ChatThread.
  children: JSX.Element;
  // the last row of the surface, usually a ChatComposer or a note that sending is not possible.
  composer?: JSX.Element;
  // replaces the group card shown when the group header is tapped.
  groupCard?: JSX.Element;
  onOpenPerson?: (id: string) => void;
  class?: string;
}

/** the conversation tab's thread screen; the host supplies the thread and composer. */
export function ChatConversationView(props: ChatConversationViewProps) {
  const t = useT();
  const layout = useContext(WorkspaceLayout);
  const cardId = createUniqueId();
  const [cardOpen, setCardOpen] = createSignal(false);
  const members = () => props.conversation.members ?? [];
  const isGroup = () => props.conversation.kind === "group";
  const presence = () => {
    const value = props.conversation.presence;
    return !isGroup() && value !== "connecting" ? value : undefined;
  };
  return (
    <Screen
      class={joinClasses("hx-chat-view", props.class)}
      title={isGroup() ? props.conversation.name : <PersonProfileRef
        person={{ ...props.conversation, id: props.conversation.personId ?? props.conversation.id }} presence={presence()} showDetail
        onOpenPerson={props.onOpenPerson ? () => props.onOpenPerson?.(props.conversation.personId ?? props.conversation.id) : undefined}
      />}
      headingLevel={3}
      onBack={props.onBack}
      backLabel={t("chat-conversations-back")}
      actions={
        <Show when={isGroup()} fallback={<Show when={layout?.wide() && props.onOpenPerson}>
          {open => <Menu label={t("devices-row-actions", { name: props.conversation.name })} icon="more"
            items={[{ id: "profile", label: t("friends-menu-profile"), onSelect: () => open()(props.conversation.personId ?? props.conversation.id) }]} />}
        </Show>}>
          <Button
            variant="ghost"
            aria-expanded={cardOpen()}
            aria-controls={cardOpen() ? cardId : undefined}
            onClick={() => setCardOpen((open) => !open)}
          >
            {t("group-member-count", { count: members().length })}
          </Button>
        </Show>
      }
      stickyBottom={props.composer}
    >
      <Show when={isGroup() && cardOpen()}>
        <div id={cardId} class="hx-chat-view__card">
          {props.groupCard ?? (
            <Stack gap="sm">
              <HxPresentationCard card={props.conversation} />
              <Show when={members().length}>
                <ul class="hx-chat-view__members" aria-label={t("groups-members")}>
                  <For each={members()}>{member => <li><PersonProfileRef person={{ id: member.id, name: member.name }} /></li>}</For>
                </ul>
              </Show>
            </Stack>
          )}
        </div>
      </Show>
      {props.children}
    </Screen>
  );
}
