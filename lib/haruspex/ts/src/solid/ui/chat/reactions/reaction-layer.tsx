import { Show, type JSX } from "solid-js";
import type { ChatMessage, ChatReactionOption } from "../types.js";
import { createMessageReaction } from "./message-reaction.js";
import { ChatReactionOverlay, type ChatReactionOverlayProps } from "./reaction-overlay.jsx";

export interface ChatReactionLayerOptions {
  // the overlay's quick strip; with onReact, rows get "react" in the hover bar and the menu.
  quickReactions?: readonly ChatReactionOption[];
  // the expanded picker, for example EmojiFullPicker from the emoji-picker subpath.
  renderFullPicker?: ChatReactionOverlayProps["renderFullPicker"];
  onReact?(messageId: string, key: string): void;
  onUnreact?(messageId: string, key: string): void;
}

// one reaction overlay for a list of messages. `open` is undefined while reactions are off.
export function createReactionLayer(props: ChatReactionLayerOptions, messages: () => readonly ChatMessage[]) {
  const reactions = createMessageReaction();
  const selected = (messageId: string) => messages().find(message => message.id === messageId)?.reactions
    ?.filter(reaction => reaction.mine).map(reaction => reaction.key);
  return {
    open: () => (props.onReact && props.quickReactions?.length ? reactions.open : undefined),
    layer: (): JSX.Element => (
      <Show when={reactions.active()}>
        {active => (
          <ChatReactionOverlay
            messageId={active().messageId}
            anchor={active().anchor}
            returnFocusTo={active().trigger}
            quickOptions={props.quickReactions ?? []}
            renderFullPicker={props.renderFullPicker}
            selected={selected(active().messageId)}
            onReact={(messageId, key) => props.onReact?.(messageId, key)}
            onUnreact={props.onUnreact}
            onClose={reactions.close}
          />
        )}
      </Show>
    ),
  };
}
