import { strict as assert } from "node:assert";
import { test } from "node:test";
import { applyPaint, createBoard, decodeSnapshot, encodeSnapshot, packSnapshot, resetBoard, unpackSnapshot } from "./board.ts";
import initFixture from "./init.json" with { type: "json" };
import fixture from "./ops.json" with { type: "json" };
import type { InitialImage } from "./board.ts";

const colorHash = (board: ReturnType<typeof createBoard>) => {
  let hash = 0x811c9dc5;
  for (const cell of board.cells) {
    for (let at = 1; at < cell.color.length; at += 2) {
      hash = Math.imul((hash ^ Number.parseInt(cell.color.slice(at, at + 2), 16)) >>> 0, 0x01000193) >>> 0;
    }
  }
  return hash.toString(16).padStart(8, "0");
};

test("shared init fixture matches logo cells for multiple seeds", () => {
  for (const entry of initFixture.seeds) {
    const board = createBoard("logo", 0, entry.seed);
    assert.equal(board.seed, entry.seed);
    assert.equal(colorHash(board), entry.fnv1a);
  }
});

test("shared ops fixture agrees on every cell", () => {
  let board = createBoard(fixture.initial as InitialImage, 0, fixture.seed);
  for (const step of fixture.steps) {
    const run = () => {
      if (step.op === "reset") return resetBoard(board, step.image as InitialImage, step.seed!);
      return applyPaint(board, step.generation!, { x: step.x!, y: step.y!, color: step.color!, seq: step.seq! });
    };
    if (step.error) {
      assert.throws(run, new RegExp(step.error));
      continue;
    }
    board = run();
    const expected = step.expect!;
    const cells = createBoard(expected.base as InitialImage, expected.generation, expected.seed).cells.slice();
    for (const cell of expected.cells) cells[cell.y * 64 + cell.x] = { color: cell.color, seq: cell.seq };
    assert.deepEqual(board, { generation: expected.generation, seed: expected.seed, cells });
  }
});

test("logo initialization is deterministic and black initialization is uniform", () => {
  const logo = createBoard("logo", 0, 0x12345678);
  assert.equal(logo.cells.length, 4096);
  assert.deepEqual(logo, createBoard("logo", 0, 0x12345678));
  assert.ok(new Set(logo.cells.map(cell => cell.color)).size > 2);
  assert.ok(createBoard("black", 0, 0xffff_ffff).cells.every(cell => cell.color === "#000000"));
});

test("authority sequence orders writes per cell and reset rejects old generations", () => {
  const initial = createBoard("black");
  const first = applyPaint(initial, 0, { x: 2, y: 3, color: "#ABCDEF", seq: 4 });
  assert.equal(first.cells[194].color, "#abcdef");
  assert.equal(applyPaint(first, 0, { x: 2, y: 3, color: "#ffffff", seq: 3 }), first);
  assert.equal(applyPaint(first, 0, { x: 2, y: 3, color: "#ffffff", seq: 4 }), first);
  const next = applyPaint(first, 0, { x: 2, y: 3, color: "#ffffff", seq: 5 });
  assert.equal(next.cells[194].color, "#ffffff");
  assert.equal(applyPaint(next, 0, { x: 3, y: 3, color: "#abcdef", seq: 1 }).cells[195].seq, 1);
  const reset = resetBoard(next, "logo", 0x12345678);
  assert.equal(reset.generation, 1);
  assert.throws(() => applyPaint(reset, 0, { x: 2, y: 3, color: "#ffffff", seq: 6 }), /generation/);
  assert.equal(applyPaint(reset, 1, { x: 2, y: 3, color: "#ffffff", seq: 1 }).cells[194].seq, 1);
});

test("resets replace every cell and advance the generation", () => {
  const logo = createBoard("logo", 0, 7);
  const painted = applyPaint(logo, 0, { x: 1, y: 1, color: "#123456", seq: 5 });
  const cleared = resetBoard(painted, "black", 8);
  assert.deepEqual(cleared, createBoard("black", 1, 8));
  const restored = resetBoard(cleared, "logo", 9);
  assert.deepEqual(restored, createBoard("logo", 2, 9));
  assert.throws(() => applyPaint(restored, 1, { x: 1, y: 1, color: "#123456", seq: 6 }), /generation/);
  assert.equal(applyPaint(restored, 2, { x: 1, y: 1, color: "#123456", seq: 1 }).cells[65].seq, 1);
});

test("rejects invalid coordinates, colors, sequences, and generations", () => {
  const board = createBoard("black");
  const op = { x: 0, y: 0, color: "#123456", seq: 1 };
  for (const x of [-1, 64, 0.5, NaN]) assert.throws(() => applyPaint(board, 0, { ...op, x }), /coordinates/);
  for (const y of [-1, 64, 0.5, Infinity]) assert.throws(() => applyPaint(board, 0, { ...op, y }), /coordinates/);
  for (const color of ["red", "#fff", "#12345678", "#xyz123", ""]) assert.throws(() => applyPaint(board, 0, { ...op, color }), /color/);
  for (const seq of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => applyPaint(board, 0, { ...op, seq }), /sequence/);
  assert.throws(() => createBoard("logo", -1, 0), /generation/);
  assert.throws(() => createBoard("logo", 0, Number.MAX_SAFE_INTEGER + 1), /seed/);
  assert.throws(() => applyPaint(board, 1, op), /generation/);
});

test("snapshots round trip and reject malformed data", () => {
  const board = applyPaint(createBoard("logo", 2, 123), 2, { x: 63, y: 63, color: "#123456", seq: 27 });
  assert.deepEqual(decodeSnapshot(encodeSnapshot(board)), board);
  assert.throws(() => decodeSnapshot("{}"), /snapshot/);
  assert.throws(() => decodeSnapshot(JSON.stringify({ ...board, cells: board.cells.slice(1) })), /snapshot/);
  assert.throws(() => decodeSnapshot(JSON.stringify({ ...board, cells: [{ color: "red", seq: 0 }, ...board.cells.slice(1)] })), /cell/);
  assert.throws(() => decodeSnapshot(JSON.stringify({ ...board, cells: [{ color: "#123456", seq: -1 }, ...board.cells.slice(1)] })), /cell/);
});

test("packed snapshots preserve arbitrary colors below the app-data frame cap", () => {
  let board = createBoard("logo", 2, 123);
  board = applyPaint(board, 2, { x: 63, y: 63, color: "#0123ab", seq: 27 });
  const packed = packSnapshot(board);
  assert.equal(packed.colors.length, 16_384);
  assert.equal(packed.seq, 27);
  assert.ok(Buffer.byteLength(JSON.stringify({ type: "necropolis:data", v: 1, body: packed })) < 64 * 1024);
  const decoded = unpackSnapshot(packed);
  assert.equal(decoded.generation, board.generation);
  assert.equal(decoded.seed, board.seed);
  assert.deepEqual(decoded.cells.map(cell => cell.color), board.cells.map(cell => cell.color));
  assert.ok(decoded.cells.every(cell => cell.seq === 27));
  assert.throws(() => unpackSnapshot({ ...packed, colors: packed.colors.slice(1) }), /packed snapshot/);
  assert.throws(() => unpackSnapshot({ ...packed, colors: "!".repeat(16_384) }), /packed snapshot/);
  assert.throws(() => unpackSnapshot({ ...packed, seq: -1 }), /packed snapshot/);
  assert.throws(() => unpackSnapshot({ ...packed, seed: 0x1_0000_0000 }), /packed snapshot/);
  const black = applyPaint(createBoard("black", 2, 2), 2, { x: 0, y: 0, color: "#0123ab", seq: 27 });
  assert.ok(packSnapshot(black).colors.startsWith("ASOr"));
});
