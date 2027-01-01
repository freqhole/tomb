type SwipePoint = Pick<PointerEvent, "pointerId" | "pointerType" | "clientX" | "clientY">;

const MIN_SWIPE_DISTANCE = 32;

export function touchSwipe(start: SwipePoint, end: SwipePoint, rtl: boolean) {
  if (start.pointerType !== "touch" || start.pointerId !== end.pointerId) return;
  const dx = end.clientX - start.clientX;
  if (Math.abs(dx) < MIN_SWIPE_DISTANCE || Math.abs(dx) <= Math.abs(end.clientY - start.clientY)) return;
  return (rtl ? dx > 0 : dx < 0) ? "reveal" : "hide";
}
