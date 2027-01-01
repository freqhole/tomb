import { onCleanup } from "solid-js";

const HOLD_MS = 500;
const SLOP_PX = 10;

/**
 * handlers for a toggle that does something else when held: a held pointer, a right click or the
 * context menu key (shift+F10 too) call `onHold`, and the click that ends the hold is swallowed.
 */
export function holdHandlers(onHold: () => void, onClick: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let start: { x: number; y: number } | undefined;
  let held = false;
  let heldAt = 0;
  const clear = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const hold = () => {
    clear();
    held = true;
    heldAt = Date.now();
    onHold();
  };
  onCleanup(clear);
  return {
    onPointerDown: (event: PointerEvent) => {
      if (event.button !== 0) return;
      held = false;
      start = { x: event.clientX, y: event.clientY };
      clear();
      timer = setTimeout(hold, HOLD_MS);
    },
    onPointerMove: (event: PointerEvent) => {
      if (timer && start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > SLOP_PX) clear();
    },
    // a right click or the menu key ends without a click, so the next press starts fresh.
    onKeyDown: () => { held = false; },
    onPointerUp: clear,
    onPointerCancel: clear,
    onPointerLeave: clear,
    onContextMenu: (event: MouseEvent) => {
      event.preventDefault();
      // a touch hold fires both the timer and the context menu; act once.
      if (!held || Date.now() - heldAt > HOLD_MS) hold();
    },
    onClick: () => {
      if (held) held = false;
      else onClick();
    },
  };
}
