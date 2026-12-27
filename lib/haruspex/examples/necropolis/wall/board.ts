import logo from "./logo.json" with { type: "json" };

export const BOARD_SIZE = 64;
const CELL_COUNT = BOARD_SIZE * BOARD_SIZE;
export const BLACK = "#000000";
const colorPattern = /^#[0-9a-f]{6}$/i;

export type Cell = Readonly<{ color: string; seq: number }>;
export type Board = Readonly<{ generation: number; cells: readonly Cell[] }>;
export type PaintOp = Readonly<{ x: number; y: number; color: string; seq: number }>;
export type InitialImage = "logo" | "black";
export type PackedSnapshot = Readonly<{ generation: number; seq: number; colors: string }>;

const validNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const validColor = (value: unknown): value is string =>
  typeof value === "string" && colorPattern.test(value);

export function createBoard(image: InitialImage, generation = 0): Board {
  if (!validNumber(generation)) throw new Error("invalid board generation");
  if (image !== "black" && image !== "logo") throw new Error("invalid board image");
  if (logo.length !== BOARD_SIZE || logo.some(row => !/^[0-9a-f]{384}$/.test(row))) {
    throw new Error("invalid board logo");
  }
  const cells = Array.from({ length: CELL_COUNT }, (_, index) => ({
    color: image === "black" ? BLACK : `#${logo[Math.floor(index / BOARD_SIZE)].slice((index % BOARD_SIZE) * 6, (index % BOARD_SIZE + 1) * 6)}`,
    seq: 0,
  }));
  return { generation, cells };
}

export function resetBoard(board: Board, image: InitialImage): Board {
  return createBoard(image, board.generation + 1);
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
  return { generation: board.generation, cells };
}

export function encodeSnapshot(board: Board): string {
  return JSON.stringify(board);
}

export function packSnapshot(board: Board): PackedSnapshot {
  if (!validNumber(board.generation) || board.cells.length !== CELL_COUNT ||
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
  return { generation: board.generation, seq, colors: btoa(bytes) };
}

export function unpackSnapshot(value: PackedSnapshot): Board {
  if (!value || !validNumber(value.generation) || !validNumber(value.seq) || typeof value.colors !== "string" ||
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
  return { generation: value.generation, cells };
}

export function decodeSnapshot(encoded: string): Board {
  const value: unknown = JSON.parse(encoded);
  if (!value || typeof value !== "object" || !("generation" in value) ||
      !validNumber(value.generation) || !("cells" in value) ||
      !Array.isArray(value.cells) || value.cells.length !== CELL_COUNT) {
    throw new Error("invalid board snapshot");
  }
  const cells = value.cells.map((cell: unknown) => {
    if (!cell || typeof cell !== "object" || !("color" in cell) || !validColor(cell.color) ||
        !("seq" in cell) || !validNumber(cell.seq)) throw new Error("invalid board cell");
    return { color: cell.color.toLowerCase(), seq: cell.seq };
  });
  return { generation: value.generation, cells };
}
