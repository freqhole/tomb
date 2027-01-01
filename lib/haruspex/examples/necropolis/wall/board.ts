import luma from "./luma.json" with { type: "json" };

export const BOARD_SIZE = 64;
const CELL_COUNT = BOARD_SIZE * BOARD_SIZE;
export const BLACK = "#000000";
const MAX_SEED = 0xffff_ffff;
const SEED_SALT = 0x9e37_79b9;
const ZERO_STATE = 0xa341_316c;
const colorPattern = /^#[0-9a-f]{6}$/i;

export type Cell = Readonly<{ color: string; seq: number }>;
export type Board = Readonly<{ generation: number; seed: number; cells: readonly Cell[] }>;
export type PaintOp = Readonly<{ x: number; y: number; color: string; seq: number }>;
export type InitialImage = "logo" | "black";
export type PackedSnapshot = Readonly<{ generation: number; seed: number; seq: number; colors: string }>;

const validNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const validSeed = (value: unknown): value is number =>
  validNumber(value) && value <= MAX_SEED;
const validColor = (value: unknown): value is string =>
  typeof value === "string" && colorPattern.test(value);

function gradient(seed: number): number[] {
  let state = (seed ^ SEED_SALT) >>> 0;
  if (state === 0) state = ZERO_STATE;
  const next = () => {
    state = (state ^ (state << 13)) >>> 0;
    state = (state ^ (state >>> 17)) >>> 0;
    state = (state ^ (state << 5)) >>> 0;
    return state;
  };
  const count = 2 + (next() & 1);
  return [0, ...Array.from({ length: count - 1 }, () => next() & 0x00ff_ffff)];
}

function colorize(value: number, stops: readonly number[]): string {
  const scaled = value * (stops.length - 1);
  const segment = Math.min(Math.floor(scaled / 255), stops.length - 2);
  const amount = scaled - segment * 255;
  const from = stops[segment];
  const to = stops[segment + 1];
  const channels = [16, 8, 0].map(shift => {
    const start = (from >>> shift) & 0xff;
    const end = (to >>> shift) & 0xff;
    return Math.floor((start * (255 - amount) + end * amount + 127) / 255);
  });
  return `#${channels.map(channel => channel.toString(16).padStart(2, "0")).join("")}`;
}

export function createBoard(image: InitialImage, generation = 0, seed = 0): Board {
  if (!validNumber(generation)) throw new Error("invalid board generation");
  if (image !== "black" && image !== "logo") throw new Error("invalid board image");
  if (!validSeed(seed)) throw new Error("invalid board seed");
  if (luma.length !== BOARD_SIZE || luma.some(row => !/^[0-9a-f]{128}$/.test(row))) {
    throw new Error("invalid board logo");
  }
  const stops = gradient(seed);
  const cells = Array.from({ length: CELL_COUNT }, (_, index) => ({
    color: image === "black" ? BLACK : colorize(
      Number.parseInt(luma[Math.floor(index / BOARD_SIZE)].slice((index % BOARD_SIZE) * 2, (index % BOARD_SIZE + 1) * 2), 16),
      stops,
    ),
    seq: 0,
  }));
  return { generation, seed, cells };
}

export function resetBoard(board: Board, image: InitialImage, seed: number): Board {
  return createBoard(image, board.generation + 1, seed);
}

export function applyPaint(board: Board, generation: number, op: PaintOp): Board {
  if (!validNumber(generation) || generation !== board.generation) throw new Error("invalid board generation");
  if (!validNumber(op.x) || op.x >= BOARD_SIZE || !validNumber(op.y) || op.y >= BOARD_SIZE) {
    throw new Error("invalid cell coordinates");
  }
  if (!validColor(op.color)) throw new Error("invalid cell color");
  if (!validNumber(op.seq) || op.seq === 0) throw new Error("invalid paint sequence");
  const index = op.y * BOARD_SIZE + op.x;
  if (op.seq <= board.cells[index].seq) return board;
  const cells = board.cells.slice();
  cells[index] = { color: op.color.toLowerCase(), seq: op.seq };
  return { generation: board.generation, seed: board.seed, cells };
}

export function encodeSnapshot(board: Board): string {
  return JSON.stringify(board);
}

export function packSnapshot(board: Board): PackedSnapshot {
  if (!validNumber(board.generation) || !validSeed(board.seed) || board.cells.length !== CELL_COUNT ||
      board.cells.some(cell => !validColor(cell.color) || !validNumber(cell.seq))) {
    throw new Error("invalid board snapshot");
  }
  let bytes = "";
  let seq = 0;
  for (const cell of board.cells) {
    const color = Number.parseInt(cell.color.slice(1), 16);
    bytes += String.fromCharCode(color >> 16, (color >> 8) & 255, color & 255);
    seq = Math.max(seq, cell.seq);
  }
  return { generation: board.generation, seed: board.seed, seq, colors: btoa(bytes) };
}

export function unpackSnapshot(value: PackedSnapshot): Board {
  if (!value || !validNumber(value.generation) || !validSeed(value.seed) || !validNumber(value.seq) || typeof value.colors !== "string" ||
      value.colors.length !== CELL_COUNT * 4) {
    throw new Error("invalid packed snapshot");
  }
  let bytes: string;
  try {
    bytes = atob(value.colors);
  } catch {
    throw new Error("invalid packed snapshot");
  }
  if (bytes.length !== CELL_COUNT * 3 || btoa(bytes) !== value.colors) throw new Error("invalid packed snapshot");
  const cells = Array.from({ length: CELL_COUNT }, (_, index) => {
    const at = index * 3;
    const rgb = (bytes.charCodeAt(at) << 16) | (bytes.charCodeAt(at + 1) << 8) | bytes.charCodeAt(at + 2);
    return { color: `#${rgb.toString(16).padStart(6, "0")}`, seq: value.seq };
  });
  return { generation: value.generation, seed: value.seed, cells };
}

export function decodeSnapshot(encoded: string): Board {
  const value: unknown = JSON.parse(encoded);
  if (!value || typeof value !== "object" || !("generation" in value) ||
      !validNumber(value.generation) || !("seed" in value) || !validSeed(value.seed) || !("cells" in value) ||
      !Array.isArray(value.cells) || value.cells.length !== CELL_COUNT) {
    throw new Error("invalid board snapshot");
  }
  const cells = value.cells.map((cell: unknown) => {
    if (!cell || typeof cell !== "object" || !("color" in cell) || !validColor(cell.color) ||
        !("seq" in cell) || !validNumber(cell.seq)) throw new Error("invalid board cell");
    return { color: cell.color.toLowerCase(), seq: cell.seq };
  });
  return { generation: value.generation, seed: value.seed, cells };
}
