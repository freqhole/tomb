import type { Board, InitialImage } from "./board.ts";

export type WallOp =
  | { readonly kind: "view" }
  | { readonly kind: "paint"; readonly generation: number; readonly x: number; readonly y: number; readonly color: string }
  | { readonly kind: "reset"; readonly generation: number; readonly image: InitialImage };

export type WallView = Readonly<{ board: Board; canPaint: boolean; canReset: boolean }>;

// needs: peer.as(app) app data
export interface WallAppData {
  apply(op: WallOp): Promise<WallView>;
  subscribe(listener: (view: WallView) => void): () => void;
}

// needs: peer.as(app).setStatus
export interface WallAppStatus {
  painting(): Promise<void>;
}

export function wallActions(data: WallAppData, current: () => WallView) {
  return {
    paint: (x: number, y: number, color: string) =>
      data.apply({ kind: "paint", generation: current().board.generation, x, y, color }),
    reset: (image: InitialImage) =>
      data.apply({ kind: "reset", generation: current().board.generation, image }),
  };
}
