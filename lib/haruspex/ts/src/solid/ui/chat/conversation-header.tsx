import { joinClasses } from "../join-classes.js";
import { PresenceDot, type PresenceDotProps } from "../people/presence-dot.jsx";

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
