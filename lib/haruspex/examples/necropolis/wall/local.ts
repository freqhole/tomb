import type { PeerSnapshot } from "../../../ts/src/peer/peer.js";
import { applyPaint, createBoard, resetBoard } from "./board.ts";
import type { WallAppData, WallRole, WallView } from "./client.ts";

export const WALL = "necropolis";
export type WallTarget = { readonly authority: string; readonly hosted: boolean };

export function wallTargets(snapshot: Pick<PeerSnapshot, "localAppHosts"> & {
  self: Pick<PeerSnapshot["self"], "id">;
  access?: { readonly joinedApps?: readonly { authority: string; app: string; title?: string }[] };
}): (WallTarget & { title?: string })[] {
  const self = snapshot.self.id;
  const targets = new Map<string, WallTarget & { title?: string }>();
  if (snapshot.localAppHosts?.includes(WALL)) targets.set(self, { authority: self, hosted: true });
  for (const joined of snapshot.access?.joinedApps ?? []) {
    if (joined.app !== WALL || joined.authority === self) continue;
    targets.set(joined.authority, {
      authority: joined.authority, hosted: false, ...(joined.title ? { title: joined.title } : {}),
    });
  }
  return [...targets.values()];
}

export function selectWall(targets: readonly WallTarget[], preferred?: string, requested?: string): WallTarget | undefined {
  const pending = requested ? { authority: requested, hosted: false } : undefined;
  return targets.find(wall => wall.authority === preferred)
    ?? (preferred === requested ? pending : undefined)
    ?? targets[0];
}

export function joinedWallRoute(snapshot: Pick<PeerSnapshot, "access" | "devices">, target: WallTarget) {
  const { devices } = snapshot;
  if (target.hosted || devices.frozen || devices.retired || devices.rulesTooNew || target.authority === devices.currentKey ||
      devices.entries.some(row => row.key === target.authority && row.status !== "active") ||
      (devices.entries.length > 0 && !devices.entries.some(row => row.key === devices.currentKey && row.status === "active"))) return;
  return snapshot.access?.joinedApps?.find(row => row.app === WALL && row.authority === target.authority);
}

/** release the previous subscription before opening the next, even when opening is asynchronous. */
export function createWallSession<T extends { close(): void }>(publish: (client: T | undefined) => void, report: (error: unknown) => void) {
  let current: T | undefined;
  let selection = 0;
  let tail = Promise.resolve();
  return (open?: () => Promise<T>) => {
    const version = ++selection;
    current?.close();
    current = undefined;
    publish(undefined);
    if (open) tail = tail.then(async () => {
      if (version !== selection) return;
      const client = await open();
      if (version !== selection) client.close();
      else publish(current = client);
    }).catch(error => { if (version === selection) report(error); });
    return tail;
  };
}

const randomSeed = () => crypto.getRandomValues(new Uint32Array(1))[0];

/**
 * a local stand-in for the wall authority, so the page can be tried per role without a cast.
 * reached with `?wall=viewer|member|admin`; nothing leaves the browser.
 */
export function localWall(role: WallRole, owner = "nancy"): WallAppData {
  const listeners = new Set<(view: WallView) => void>();
  let sequence = 0;
  let view: WallView = {
    board: createBoard("logo", 0, randomSeed()), name: `${owner}'s wall`,
    canPaint: role !== "viewer", canReset: role === "admin", canShare: role === "admin",
  };
  return {
    async apply(op) {
      if (op.kind === "paint" && view.canPaint)
        view = { ...view, board: applyPaint(view.board, op.generation, { x: op.x, y: op.y, color: op.color, seq: ++sequence }) };
      else if (op.kind === "reset" && view.canReset) {
        view = { ...view, board: resetBoard(view.board, op.image, randomSeed()) };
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
