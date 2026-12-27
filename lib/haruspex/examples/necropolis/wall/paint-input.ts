import { BLACK, BOARD_SIZE } from "./board.ts";

export function paintColor(color: string, event: { button: number; ctrlKey: boolean; metaKey: boolean }): string | undefined {
  if (event.button !== 0 && event.button !== 2) return undefined;
  return event.button === 2 || event.ctrlKey || event.metaKey ? BLACK : color;
}

export type PaintCell = Readonly<{ x: number; y: number; color: string }>;
export type PaintBatch = Readonly<{ generation: number; cells: readonly PaintCell[] }>;

const SEND_INTERVAL_MS = 8_000;
const MAX_BATCH_CELLS = 512;
const MAX_PENDING_CELLS = BOARD_SIZE * BOARD_SIZE;

export class PaintBatcher {
  private readonly pending = new Map<string, { generation: number; cell: PaintCell }>();
  private lastSent: number | undefined;

  add(generation: number, cell: PaintCell): void {
    if (!Number.isSafeInteger(generation) || generation < 0 ||
        !Number.isInteger(cell.x) || cell.x < 0 || cell.x >= BOARD_SIZE ||
        !Number.isInteger(cell.y) || cell.y < 0 || cell.y >= BOARD_SIZE ||
        !/^#[0-9a-f]{6}$/i.test(cell.color)) {
      throw new Error("invalid paint");
    }
    const key = `${generation}:${cell.x}:${cell.y}`;
    if (!this.pending.has(key) && this.pending.size >= MAX_PENDING_CELLS) {
      throw new Error("paint queue is full");
    }
    this.pending.set(key, { generation, cell: { ...cell } });
  }

  take(now: number): PaintBatch | undefined {
    if (!Number.isFinite(now)) throw new Error("invalid clock");
    if (this.lastSent !== undefined && now - this.lastSent < SEND_INTERVAL_MS) return undefined;
    const first = this.pending.values().next().value;
    if (!first) return undefined;
    const cells: PaintCell[] = [];
    for (const [key, item] of this.pending) {
      if (item.generation !== first.generation) continue;
      cells.push(item.cell);
      this.pending.delete(key);
      if (cells.length === MAX_BATCH_CELLS) break;
    }
    this.lastSent = now;
    return { generation: first.generation, cells };
  }

  discardExcept(generation: number): void {
    for (const [key, item] of this.pending) {
      if (item.generation !== generation) this.pending.delete(key);
    }
  }

  clear(): void {
    this.pending.clear();
  }
}
