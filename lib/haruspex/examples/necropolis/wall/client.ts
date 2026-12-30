import { applyPaint, unpackSnapshot, type Board, type InitialImage, type PackedSnapshot } from "./board.ts";
import { PaintBatcher, type PaintBatch } from "./paint-input.ts";

export type WallView = Readonly<{
  board: Board;
  name: string;
  revision?: number;
  canPaint: boolean;
  canReset: boolean;
  canShare: boolean;
  notice?: string;
}>;

export type WallOp =
  | { readonly kind: "view" }
  | { readonly kind: "paint"; readonly generation: number; readonly x: number; readonly y: number; readonly color: string }
  | { readonly kind: "reset"; readonly generation: number; readonly image: InitialImage }
  | { readonly kind: "rename"; readonly name: string };

export interface WallAppData {
  apply(op: WallOp): Promise<WallView>;
  subscribe(listener: (view: WallView) => void): () => void;
}

export type WallRole = "viewer" | "member" | "admin";

export interface WallTransport {
  subscribe(listener: (message: unknown) => void): Promise<() => void>;
  send(body: Record<string, unknown>): Promise<void>;
}

export const wallRole = (view: WallView): WallRole =>
  view.canReset ? "admin" : view.canPaint ? "member" : "viewer";

export function wallActions(data: WallAppData, current: () => WallView) {
  return {
    paint: (x: number, y: number, color: string) =>
      data.apply({ kind: "paint", generation: current().board.generation, x, y, color }),
    reset: (image: InitialImage) =>
      data.apply({ kind: "reset", generation: current().board.generation, image }),
    rename: (name: string) => data.apply({ kind: "rename", name }),
  };
}

type LiveView = WallView & { revision: number };
type Result = { resolve(): void; reject(error: Error): void };
type Control = { body: Record<string, unknown>; result: Result };
type Overlay = { generation: number; color: string; version: number };

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const number = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const seed = (value: unknown): value is number =>
  number(value) && value <= 0xffff_ffff;
const packed = (value: unknown): value is PackedSnapshot =>
  object(value) && number(value.generation) && seed(value.seed) && number(value.seq) && typeof value.colors === "string";

class Rejected extends Error {}

export class WallClient implements WallAppData {
  private readonly batcher = new PaintBatcher();
  private readonly listeners = new Set<(view: WallView) => void>();
  private readonly controls: Control[] = [];
  private readonly pending = new Map<string, Result>();
  private readonly overlay = new Map<string, Overlay>();
  private base?: LiveView;
  private stop?: () => void;
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;
  private closed = false;
  private resyncing = false;
  private nextSend = 0;
  private counter = 0;
  private version = 0;
  lastError?: string;
  private readonly transport: WallTransport;
  private readonly username: string;

  constructor(transport: WallTransport, username: string) {
    this.transport = transport;
    this.username = username;
  }

  async start(): Promise<void> {
    this.stop = await this.transport.subscribe(message => this.receive(message));
    this.timer = setInterval(() => { void this.flush(); }, 250);
  }

  get current(): WallView | undefined {
    if (!this.base) return undefined;
    const cells = this.base.board.cells.slice();
    for (const [key, paint] of this.overlay) {
      if (paint.generation !== this.base.board.generation) continue;
      const index = Number(key);
      cells[index] = { ...cells[index], color: paint.color };
    }
    return { ...this.base, board: { ...this.base.board, cells } };
  }

  subscribe(listener: (view: WallView) => void): () => void {
    this.listeners.add(listener);
    if (this.current) listener(this.current);
    return () => this.listeners.delete(listener);
  }

  async apply(op: WallOp): Promise<WallView> {
    if (op.kind === "view") await this.control({ op: "view", username: this.username });
    else if (op.kind === "paint") {
      if (op.generation !== this.base?.board.generation) throw new Error("wall changed; paint again");
      this.paint(op.x, op.y, op.color);
    } else if (op.kind === "reset") {
      if (op.generation !== this.base?.board.generation) throw new Error("wall changed; reset again");
      await this.reset(op.image);
    } else await this.rename(op.name);
    const view = this.current;
    if (!view) throw new Error("wall snapshot is unavailable");
    return view;
  }

  paint(x: number, y: number, color: string): void {
    if (!this.base?.canPaint) throw new Error("painting is not allowed");
    const generation = this.base.board.generation;
    this.batcher.add(generation, { x, y, color });
    this.overlay.set(String(y * 64 + x), { generation, color: color.toLowerCase(), version: ++this.version });
    this.notify();
    void this.flush();
  }

  reset(image: InitialImage): Promise<void> {
    if (!this.base?.canReset) return Promise.reject(new Error("reset is not allowed"));
    return this.control({ op: "reset", image, generation: this.base.board.generation });
  }

  rename(name: string): Promise<void> {
    if (!this.base?.canReset) return Promise.reject(new Error("renaming is not allowed"));
    return this.control({ op: "rename", name });
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.stop?.();
    for (const item of [...this.controls.map(control => control.result), ...this.pending.values()]) {
      item.reject(new Error("wall closed"));
    }
    this.controls.length = 0;
    this.pending.clear();
    this.listeners.clear();
  }

  private notify(): void {
    const view = this.current;
    if (view) for (const listener of this.listeners) listener(view);
  }

  private notice(message: string): void {
    this.lastError = message;
    if (this.base) this.base = { ...this.base, notice: message };
    this.notify();
  }

  private control(body: Record<string, unknown>): Promise<void> {
    if (this.closed) return Promise.reject(new Error("wall closed"));
    if (this.controls.length >= 16) return Promise.reject(new Error("wall request queue is full"));
    return new Promise((resolve, reject) => {
      this.controls.push({ body, result: { resolve, reject } });
      void this.flush();
    });
  }

  private resync(): void {
    if (this.resyncing || this.closed) return;
    this.resyncing = true;
    void this.control({ op: "view", username: this.username })
      .catch(error => this.notice(error instanceof Error ? error.message : String(error)))
      .finally(() => { this.resyncing = false; });
  }

  private async flush(): Promise<void> {
    if (this.busy || this.closed || Date.now() < this.nextSend) return;
    const control = this.controls.shift();
    const batch = control ? undefined : this.batcher.take(Date.now());
    if (!control && !batch) return;
    this.busy = true;
    this.nextSend = Date.now() + 8_000;
    const versions = batch?.cells.map(cell => [String(cell.y * 64 + cell.x), this.overlay.get(String(cell.y * 64 + cell.x))?.version] as const);
    try {
      await this.request(control?.body ?? { op: "paint", ...batch });
      control?.result.resolve();
      if (versions) this.clearSent(versions);
    } catch (error) {
      const reason = error instanceof Error ? error : new Error(String(error));
      control?.result.reject(reason);
      if (batch && versions) {
        if (error instanceof Rejected) this.clearSent(versions);
        else this.restore(batch, versions);
      }
      this.notice(reason.message);
    } finally {
      this.busy = false;
    }
  }

  private clearSent(versions: readonly (readonly [string, number | undefined])[]): void {
    for (const [key, version] of versions) {
      if (this.overlay.get(key)?.version === version) this.overlay.delete(key);
    }
    this.notify();
  }

  private restore(batch: PaintBatch, versions: readonly (readonly [string, number | undefined])[]): void {
    if (!this.base?.canPaint || this.base.board.generation !== batch.generation) return;
    batch.cells.forEach((cell, index) => {
      const [key, version] = versions[index];
      if (this.overlay.get(key)?.version === version) this.batcher.add(batch.generation, cell);
    });
  }

  private async request(body: Record<string, unknown>): Promise<void> {
    const id = String(++this.counter);
    let timer: ReturnType<typeof setTimeout>;
    const response = new Promise<void>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      timer = setTimeout(() => reject(new Error("wall response timed out")), 25_000);
    });
    try {
      await Promise.all([this.transport.send({ ...body, id }), response]);
    } finally {
      clearTimeout(timer!);
      this.pending.delete(id);
    }
  }

  private receive(value: unknown): void {
    if (!object(value) || !number(value.revision) || typeof value.name !== "string" ||
        typeof value.canPaint !== "boolean" || typeof value.canReset !== "boolean" ||
        typeof value.canShare !== "boolean") {
      this.notice("invalid wall update");
      this.resync();
      return;
    }
    let board: Board;
    try {
      if (value.kind === "snapshot" && packed(value.board)) {
        board = unpackSnapshot(value.board);
      } else if (value.kind === "delta" && this.base && number(value.base) &&
                 value.base === this.base.revision && number(value.generation) &&
                 Array.isArray(value.cells) && value.cells.length <= 512) {
        board = this.base.board;
        for (const cell of value.cells) {
          if (!object(cell) || !number(cell.x) || !number(cell.y) || !number(cell.seq) ||
              typeof cell.color !== "string") throw new Error("invalid wall delta");
          board = applyPaint(board, value.generation, { x: cell.x, y: cell.y, color: cell.color, seq: cell.seq });
        }
      } else {
        throw new Error("wall update was missed");
      }
    } catch (error) {
      this.notice(error instanceof Error ? error.message : String(error));
      this.resync();
      return;
    }
    if (!this.base || value.revision >= this.base.revision) {
      if (this.base && board.generation !== this.base.board.generation) {
        this.batcher.discardExcept(board.generation);
        this.overlay.clear();
      }
      if (!value.canPaint) {
        this.batcher.clear();
        this.overlay.clear();
      }
      this.base = {
        board, name: value.name, revision: value.revision,
        canPaint: value.canPaint, canReset: value.canReset, canShare: value.canShare,
        ...(typeof value.notice === "string" ? { notice: value.notice } : {}),
      };
      this.notify();
    }
    if (Array.isArray(value.results)) {
      for (const result of value.results) {
        if (!object(result) || typeof result.id !== "string") continue;
        const pending = this.pending.get(result.id);
        if (typeof result.error === "string") pending?.reject(new Rejected(result.error));
        else if (result.error === null) pending?.resolve();
      }
    }
  }
}
