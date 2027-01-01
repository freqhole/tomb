import { onMount } from "solid-js";
import { joinClasses } from "../join-classes.js";
import { PresenceDot, type PresenceDotProps } from "../people/presence-dot.jsx";
import { useT } from "../i18n/context.jsx";
import { Menu } from "../patterns/menu/index.jsx";
import { Button } from "../primitives/index.js";

export interface ChatConversationHeaderProps {
  name: string;
  presence: PresenceDotProps["presence"];
  class?: string;
}

export function ChatConversationHeader(props: ChatConversationHeaderProps) {
  return (
    <header class={joinClasses("hx-chat-header", props.class)}>
      <h3>{props.name}</h3>
      <PresenceDot presence={props.presence} />
    </header>
  );
}

export function ChatThreadMenu(props: {
  name: string;
  muted?: boolean;
  onMute?: () => void;
  onOpenPerson?: () => void;
  onClear?: () => void;
}) {
  const t = useT();
  return <Menu label={t("devices-row-actions", { name: props.name })} icon="more" items={[
    ...(props.onOpenPerson ? [{ id: "profile", label: t("friends-menu-profile"), onSelect: props.onOpenPerson }] : []),
    ...(props.onMute ? [{ id: "mute", label: t(props.muted ? "chat-unmute" : "chat-mute"), onSelect: props.onMute }] : []),
    ...(props.onClear ? [{ id: "clear", label: t("chat-clear"), icon: "trash" as const, danger: true, onSelect: props.onClear }] : []),
  ]} />;
}

export function ChatClearConfirm(props: { busy?: boolean; onConfirm(): void; onCancel(): void }) {
  const t = useT();
  let cancel: HTMLButtonElement | undefined;
  onMount(() => cancel?.focus({ preventScroll: true }));
  return <section class="hx-flow-notice" aria-label={t("chat-clear-question")} onKeyDown={event => {
    if (event.key !== "Escape" || props.busy) return;
    event.stopPropagation();
    props.onCancel();
  }}>
    <p>{t("chat-clear-question")}</p>
    <div class="hx-actions">
      <Button ref={element => (cancel = element)} disabled={props.busy} onClick={props.onCancel}>{t("chat-cancel")}</Button>
      <Button variant="danger" loading={props.busy} onClick={props.onConfirm}>{t("chat-clear")}</Button>
    </div>
  </section>;
}
