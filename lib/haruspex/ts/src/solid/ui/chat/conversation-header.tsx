import { joinClasses } from "../join-classes.js";
import { PresenceDot, type PresenceDotProps } from "../people/presence-dot.jsx";
import { useT } from "../i18n/context.jsx";
import { Menu } from "../patterns/menu/index.jsx";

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
}) {
  const t = useT();
  return <Menu label={t("devices-row-actions", { name: props.name })} icon="more" items={[
    ...(props.onOpenPerson ? [{ id: "profile", label: t("friends-menu-profile"), onSelect: props.onOpenPerson }] : []),
    ...(props.onMute ? [{ id: "mute", label: t(props.muted ? "chat-unmute" : "chat-mute"), onSelect: props.onMute }] : []),
  ]} />;
}
