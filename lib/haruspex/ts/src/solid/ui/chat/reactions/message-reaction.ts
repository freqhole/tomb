import { createSignal, type Accessor } from "solid-js";

export interface MessageReactionTarget {
  messageId: string;
  // the message row the overlay positions against.
  anchor: HTMLElement;
  // where focus goes back to when the overlay closes.
  trigger?: HTMLElement;
}

export interface MessageReactionController {
  active: Accessor<MessageReactionTarget | null>;
  activeMessageId: Accessor<string | null>;
  open(messageId: string, anchor: HTMLElement, trigger?: HTMLElement): void;
  close(): void;
}

// one controller per thread: it tracks the single message whose reaction overlay is open. the row's hover bar,
// its menu (right click, long press, context menu key) and the add chip open it.
export function createMessageReaction(): MessageReactionController {
  const [active, setActive] = createSignal<MessageReactionTarget | null>(null);
  return {
    active,
    activeMessageId: () => active()?.messageId ?? null,
    open: (messageId, anchor, trigger) => setActive({ messageId, anchor, trigger }),
    close: () => setActive(null),
  };
}
