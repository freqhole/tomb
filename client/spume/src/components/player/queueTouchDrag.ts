interface TouchDragCallbacks<T> {
  onStart: (value: T) => void;
  onMove: (value: T, clientY: number) => void;
  onDrop: (value: T) => void;
  onCancel: () => void;
}

export function createQueueTouchDrag<T>(callbacks: TouchDragCallbacks<T>) {
  let session:
    | {
        value: T;
        target: HTMLElement;
        identifier: number;
        startX: number;
        startY: number;
        active: boolean;
      }
    | undefined;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;

  const cancel = () => {
    const active = session?.active;
    session = undefined;
    clearTimeout(holdTimer);
    holdTimer = undefined;
    document.removeEventListener("touchmove", move);
    document.removeEventListener("touchend", end);
    document.removeEventListener("touchcancel", cancel);
    document.removeEventListener("touchstart", checkTouches);
    document.removeEventListener("scroll", cancelPending, true);
    document.removeEventListener("contextmenu", preventContextMenu, true);
    window.removeEventListener("blur", cancel);
    if (active) callbacks.onCancel();
  };

  const checkTouches = (event: TouchEvent) => {
    if (event.touches.length !== 1) cancel();
  };

  const cancelPending = () => {
    if (session && !session.active) cancel();
  };

  const preventContextMenu = (event: MouseEvent) => {
    if (event.target instanceof Node && session?.target.contains(event.target)) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const move = (event: TouchEvent) => {
    const current = session;
    if (!current) return;
    if (event.touches.length !== 1) {
      cancel();
      return;
    }
    const touch = Array.from(event.changedTouches).find(
      (item) => item.identifier === current.identifier
    );
    if (!touch) return;
    if (!current.active) {
      if (
        Math.abs(touch.clientX - current.startX) >= 8 ||
        Math.abs(touch.clientY - current.startY) >= 8
      ) {
        cancel();
      }
      return;
    }
    if (!event.cancelable) {
      cancel();
      return;
    }
    event.preventDefault();
    callbacks.onMove(current.value, touch.clientY);
  };

  const end = (event: TouchEvent) => {
    const current = session;
    if (!current) return;
    const touch = Array.from(event.changedTouches).find(
      (item) => item.identifier === current.identifier
    );
    if (!touch) return;
    try {
      if (current.active && event.cancelable) {
        event.preventDefault();
        callbacks.onMove(current.value, touch.clientY);
        callbacks.onDrop(current.value);
      }
    } finally {
      cancel();
    }
  };

  const start = (event: TouchEvent, value: T) => {
    cancel();
    const target = event.currentTarget;
    if (event.touches.length !== 1 || !(target instanceof HTMLElement)) return;
    const interactive =
      event.target instanceof Element
        ? event.target.closest(
            "button, a, input, select, textarea, [role='button'], [contenteditable='true']"
          )
        : null;
    if (interactive && target.contains(interactive)) return;
    event.stopPropagation();
    const touch = event.touches[0];
    session = {
      value,
      target,
      identifier: touch.identifier,
      startX: touch.clientX,
      startY: touch.clientY,
      active: false,
    };
    holdTimer = setTimeout(() => {
      holdTimer = undefined;
      if (!session?.target.isConnected) {
        cancel();
        return;
      }
      session.active = true;
      callbacks.onStart(session.value);
    }, 500);
    // only an activated hold prevents scrolling or the compatibility click.
    document.addEventListener("touchmove", move, { passive: false });
    document.addEventListener("touchend", end, { passive: false });
    document.addEventListener("touchcancel", cancel);
    document.addEventListener("touchstart", checkTouches);
    document.addEventListener("scroll", cancelPending, true);
    document.addEventListener("contextmenu", preventContextMenu, true);
    window.addEventListener("blur", cancel);
  };

  return { start, cancel, isEngaged: () => session !== undefined };
}
