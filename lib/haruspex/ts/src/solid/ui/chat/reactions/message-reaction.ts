import { createSignal, onCleanup, type Accessor } from "solid-js";

export const DEFAULT_LONG_PRESS_MS = 400;
export const DEFAULT_LONG_PRESS_MOVE_TOLERANCE_PX = 10;

export interface MessageReactionOptions {
  // how long a finger has to rest on a message before the overlay opens.
  longPressMs?: number;
  // how far the finger may drift before the press counts as a scroll and is dropped.
  moveTolerancePx?: number;
}

export interface MessageReactionTarget {
  messageId: string;
  // the message row the overlay positions against.
  anchor: HTMLElement;
  // where focus goes back to when the overlay closes.
  trigger?: HTMLElement;
}

export interface MessageReactionHandlers {
  onTouchStart(event: TouchEvent): void;
  onTouchMove(event: TouchEvent): void;
  onTouchEnd(event: TouchEvent): void;
  onTouchCancel(): void;
  onContextMenu(event: Event): void;
}

export interface MessageReactionController {
  active: Accessor<MessageReactionTarget | null>;
  activeMessageId: Accessor<string | null>;
  open(messageId: string, anchor: HTMLElement, trigger?: HTMLElement): void;
  close(): void;
  // with a message id, spread the handlers on that row. without one, spread them on the thread
  // and the pressed row is found through its data-message-id attribute.
  handlers(messageId?: string): MessageReactionHandlers;
}

const TYPING_TARGET = "input, textarea, select, [contenteditable]";

function vibrate() {
  if (typeof navigator !== "undefined") navigator.vibrate?.(10);
}

// one controller per thread: it tracks the single message whose reaction overlay is open.
export function createMessageReaction(options?: MessageReactionOptions): MessageReactionController {
  const longPressMs = options?.longPressMs ?? DEFAULT_LONG_PRESS_MS;
  const tolerance = options?.moveTolerancePx ?? DEFAULT_LONG_PRESS_MOVE_TOLERANCE_PX;
  const [active, setActive] = createSignal<MessageReactionTarget | null>(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let fired = false;
  let startX = 0;
  let startY = 0;

  const clearPress = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  onCleanup(clearPress);

  const open = (messageId: string, anchor: HTMLElement, trigger?: HTMLElement) => {
    setActive({ messageId, anchor, trigger });
  };

  const resolve = (event: TouchEvent, messageId?: string): MessageReactionTarget | null => {
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest(TYPING_TARGET)) return null;
    if (messageId !== undefined) {
      return event.currentTarget instanceof HTMLElement ? { messageId, anchor: event.currentTarget } : null;
    }
    const row = target?.closest<HTMLElement>("[data-message-id]");
    const id = row?.dataset.messageId;
    return row && id ? { messageId: id, anchor: row } : null;
  };

  const handlers = (messageId?: string): MessageReactionHandlers => ({
    onTouchStart(event) {
      clearPress();
      fired = false;
      if (event.touches.length !== 1) return;
      const pressed = resolve(event, messageId);
      if (!pressed) return;
      startX = event.touches[0].clientX;
      startY = event.touches[0].clientY;
      timer = setTimeout(() => {
        timer = undefined;
        fired = true;
        vibrate();
        open(pressed.messageId, pressed.anchor);
      }, longPressMs);
    },
    onTouchMove(event) {
      if (timer === undefined) return;
      const touch = event.touches[0];
      if (!touch || Math.abs(touch.clientX - startX) > tolerance || Math.abs(touch.clientY - startY) > tolerance) clearPress();
    },
    onTouchEnd(event) {
      clearPress();
      // keep the lifted finger from clicking whatever the overlay put under it.
      if (fired && event.cancelable) event.preventDefault();
      fired = false;
    },
    onTouchCancel() {
      clearPress();
      fired = false;
    },
    onContextMenu(event) {
      // a long press would otherwise also open the browser menu.
      if (active() || timer !== undefined) event.preventDefault();
    },
  });

  return {
    active,
    activeMessageId: () => active()?.messageId ?? null,
    open,
    close: () => {
      clearPress();
      setActive(null);
    },
    handlers,
  };
}
