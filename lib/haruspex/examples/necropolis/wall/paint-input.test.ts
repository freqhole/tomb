import { strict as assert } from "node:assert";
import { test } from "node:test";
import { PaintBatcher, paintColor } from "./paint-input.ts";

test("right, control, and command painting use black without changing normal painting", () => {
  const left = { button: 0, ctrlKey: false, metaKey: false };
  assert.equal(paintColor("#123456", left), "#123456");
  assert.equal(paintColor("#123456", { ...left, button: 2 }), "#000000");
  assert.equal(paintColor("#123456", { ...left, ctrlKey: true }), "#000000");
  assert.equal(paintColor("#123456", { ...left, metaKey: true }), "#000000");
  assert.equal(paintColor("#123456", { ...left, button: 1 }), undefined);
});

test("paint batches coalesce cells and leave room below the app-data budget", () => {
  const batcher = new PaintBatcher();
  batcher.add(0, { x: 1, y: 2, color: "#123456" });
  batcher.add(0, { x: 1, y: 2, color: "#abcdef" });
  batcher.add(1, { x: 1, y: 2, color: "#ffffff" });
  assert.deepEqual(batcher.take(0), { generation: 0, cells: [{ x: 1, y: 2, color: "#abcdef" }] });
  assert.equal(batcher.take(7_999), undefined);
  assert.deepEqual(batcher.take(8_000), { generation: 1, cells: [{ x: 1, y: 2, color: "#ffffff" }] });
  assert.equal(batcher.take(16_000), undefined);

  for (let i = 0; i < 513; i++) {
    batcher.add(1, { x: i % 64, y: Math.floor(i / 64), color: "#000000" });
  }
  const first = batcher.take(16_000);
  assert.equal(first?.cells.length, 512);
  assert.ok(Buffer.byteLength(JSON.stringify({ type: "necropolis:data", v: 1, body: first })) < 64 * 1024);
  assert.equal(batcher.take(24_000)?.cells.length, 1);
  assert.throws(() => batcher.add(1, { x: 64, y: 0, color: "#000000" }), /invalid paint/);
});

test("sustained painting emits at most eight batches per minute", () => {
  const batcher = new PaintBatcher();
  let sent = 0;
  for (let now = 0; now < 60_000; now += 1_000) {
    batcher.add(0, { x: 1, y: 1, color: "#123456" });
    if (batcher.take(now)) sent++;
  }
  assert.equal(sent, 8);
});
