import { createSignal, createUniqueId, Show, type JSX } from "solid-js";
import { joinClasses } from "../../join-classes.js";
import { useT } from "../../i18n/context.jsx";
import { MemberAvatarStack } from "../../people/member-avatar-stack.jsx";
import { PresenceDot } from "../../people/presence-dot.jsx";
import { HxPresentationCard } from "../../presentation/index.js";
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
  class?: string;
}

/*
 * one surface for an open conversation: a slim back row, the thread and the composer as its last row.
 * a direct conversation's back row holds only the person's name and presence dot; a group's holds the
 * group header (name and member count), which opens the group card.
 */
export function ChatConversationView(props: ChatConversationViewProps) {
  const t = useT();
  const cardId = createUniqueId();
  const [cardOpen, setCardOpen] = createSignal(false);
  const members = () => props.conversation.members ?? [];
  return (
    <section class={joinClasses("hx-chat-view", props.class)} data-kind={props.conversation.kind} aria-label={props.conversation.name}>
      <div class="hx-chat-view__bar">
        <button type="button" class="hx-chat-view__back" aria-label={t("chat-conversations-back")} title={t("chat-conversations-back")}
          onClick={() => props.onBack()}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="m15 6-6 6 6 6" />
          </svg>
        </button>
        <Show when={props.conversation.kind === "group"} fallback={
          <h3 class="hx-chat-view__title">
            <span class="hx-chat-view__name">{props.conversation.name}</span>
            <Show when={props.conversation.presence !== "connecting" && props.conversation.presence}>
              {presence => <PresenceDot presence={presence()} classes={{ label: "hx-chat-view__presence-text" }} />}
            </Show>
          </h3>
        }>
          <h3 class="hx-chat-view__title">
            <button type="button" class="hx-chat-view__header" aria-expanded={cardOpen()} aria-controls={cardOpen() ? cardId : undefined}
              onClick={() => setCardOpen(open => !open)}>
              <span class="hx-chat-view__name">{props.conversation.name}</span>
              <span class="hx-chat-view__count">{t("group-member-count", { count: members().length })}</span>
            </button>
          </h3>
        </Show>
      </div>
      <Show when={props.conversation.kind === "group" && cardOpen()}>
        <div id={cardId} class="hx-chat-view__card">
          {props.groupCard ?? (
            <>
              <HxPresentationCard card={props.conversation} />
              <MemberAvatarStack members={members()} max={8} size="lg" />
            </>
          )}
        </div>
      </Show>
      <div class="hx-chat-view__thread">{props.children}</div>
      <Show when={props.composer}>
        <div class="hx-chat-view__composer">{props.composer}</div>
      </Show>
    </section>
  );
}
