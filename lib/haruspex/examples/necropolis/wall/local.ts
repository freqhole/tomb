import { applyPaint, createBoard, resetBoard } from "./board.ts";
import type { WallAppData, WallRole, WallView } from "./haruspex.ts";

/**
 * a local stand-in for the wall authority, so the page can be tried per role without a cast.
 * reached with `?wall=viewer|member|admin`; nothing leaves the browser.
 */
export function localWall(role: WallRole, owner = "nancy"): WallAppData {
  const listeners = new Set<(view: WallView) => void>();
  let sequence = 0;
  let view: WallView = {
    board: createBoard("logo"), name: `${owner}'s wall`,
    canPaint: role !== "viewer", canReset: role === "admin", canShare: role === "admin",
  };
  return {
    async apply(op) {
      if (op.kind === "paint" && view.canPaint)
        view = { ...view, board: applyPaint(view.board, op.generation, { x: op.x, y: op.y, color: op.color, seq: ++sequence }) };
      else if (op.kind === "reset" && view.canReset) {
        view = { ...view, board: resetBoard(view.board, op.image) };
        sequence = 0;
      } else if (op.kind === "rename" && view.canReset) view = { ...view, name: op.name };
      else if (op.kind !== "view") throw new Error(`${role} may not ${op.kind}`);
      listeners.forEach(listener => listener(view));
      return view;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
