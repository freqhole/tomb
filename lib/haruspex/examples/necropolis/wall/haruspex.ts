import type { PeerKey } from "../../../ts/src/identity/index.js";
import type { AppDataPeer, RemotePeer } from "../../../ts/src/peer/peer.js";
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

export type WallConnectResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "invalid" | "friend" | "knock"; readonly detail?: string };

export interface WallShare {
  open(button: HTMLButtonElement): void;
}

export type WallRole = "viewer" | "member" | "admin";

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

type Peer = { as(app: string): AppDataPeer };
type LiveView = WallView & { revision: number };
type Result = { resolve(): void; reject(error: Error): void };
type Control = { body: Record<string, unknown>; result: Result };
type Overlay = { generation: number; color: string; version: number };

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const number = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const packed = (value: unknown): value is PackedSnapshot =>
  object(value) && number(value.generation) && number(value.seq) && typeof value.colors === "string";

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

  private readonly app: AppDataPeer;
  private readonly authority: PeerKey;
  private readonly username: string;

  constructor(app: AppDataPeer, authority: PeerKey, username: string) {
    this.app = app;
    this.authority = authority;
    this.username = username;
  }

  async start(): Promise<void> {
    // receive only messages authenticated as the selected wall authority.
    const subscription = await this.app.subscribe(data => {
      if (data.from === this.authority && data.app === "wall") this.receive(data.body);
    });
    if (!subscription.ok) throw new Error(`wall subscription failed: ${subscription.reason}`);
    this.stop = subscription.value;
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
    // cancel the app-data subscription when the wall closes.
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
      // send through the scoped app-data facade as this client identity.
      const sent = await this.app.send(this.authority, { ...body, id });
      if (sent !== "delivered") throw new Error(`wall request ${sent}`);
      await response;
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

export async function connectWall(peer: Peer, authority: PeerKey, username: string): Promise<WallClient> {
  // scope all wall traffic to this app.
  const client = new WallClient(peer.as("wall"), authority, username);
  await client.start();
  return client;
}

// needs: peer.as(app).setStatus
export interface WallAppStatus {
  painting(): Promise<void>;
}

/** the friend link in a bare link or in a cast host line ending in `friend link: <link>`. */
export const wallLinkText = (text: string) => text.trim().split(/\s+/).at(-1) ?? "";

export type WallPeer = Peer & Pick<RemotePeer, "addFriend" | "access" | "profile">;

export const canJoinWall = (peer: object): peer is WallPeer => "access" in peer && "as" in peer;

/**
 * the first connect asks the wall peer for friendship, then knocks for viewer access; the
 * wall's owner admits it through the normal consent flow. an existing friendship is fine.
 * needs: ACCESS-1-FINISH-2 app-qualified knock fields in TypeScript (app "wall").
 * needs: the wall peer accepting the friend request and admitting the knock.
 */
export async function requestWall(peer: WallPeer, authority: PeerKey, introduction: string): Promise<WallConnectResult> {
  const friend = await peer.addFriend(authority, introduction);
  if (!friend.ok && friend.reason !== "refused") return { ok: false, reason: "friend", detail: "detail" in friend ? friend.detail : friend.reason };
  const knock = await peer.access.knock(authority, { kind: "resource", resourceId: "wall", requestedRole: "viewer" }, introduction);
  if (!knock.ok && knock.reason !== "already_pending") return { ok: false, reason: "knock", detail: knock.detail };
  return { ok: true };
}

/** local development: the wall link the cast host wrote to `.data/cast/links.json`, served by vite. */
export async function castWallLink(): Promise<string | undefined> {
  const response = await fetch("./cast-links.json", { cache: "no-store" }).catch(() => undefined);
  if (!response?.ok) return undefined;
  const links: unknown = await response.json().catch(() => undefined);
  const link = object(links) && object(links.apps) && object(links.apps.wall) ? links.apps.wall.link : undefined;
  return typeof link === "string" ? link : undefined;
}
