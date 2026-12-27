import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { PeerKey } from "../../../ts/src/identity/index.js";
import { applyPaint, createBoard, packSnapshot } from "./board.ts";
import { WallClient, type WallTransport } from "./client.ts";

test("clients batch optimistic paints, reject spoofed updates and resynchronize", async t => {
  let now = 100_000;
  t.mock.method(Date, "now", () => now);
  const authority = `ed25519-v1:${"01".repeat(32)}` as PeerKey;
  const member = `ed25519-v1:${"02".repeat(32)}` as PeerKey;
  const viewer = `ed25519-v1:${"03".repeat(32)}` as PeerKey;
  type Message = { app: string; from: PeerKey; body: unknown };
  const listeners = new Map<PeerKey, (message: Message) => void>();
  const requests: { from: PeerKey; op: string }[] = [];
  let board = createBoard("black");
  let revision = 0;
  const emit = (to: PeerKey, body: unknown, from = authority) =>
    listeners.get(to)?.({ app: "wall", from, body });
  const snapshot = (to: PeerKey, id?: string) => ({
    kind: "snapshot", board: packSnapshot(board), revision, name: "test wall",
    canPaint: to === member, canReset: false, canShare: false, notice: null,
    results: id ? [{ id, error: null }] : [],
  });
  const transport = (from: PeerKey): WallTransport => ({
    async subscribe(listener) {
      listeners.set(from, message => {
        if (message.from === authority && message.app === "wall") listener(message.body);
      });
      return () => { listeners.delete(from); };
    },
    async send(body) {
          assert.ok(body && typeof body === "object" && "op" in body && "id" in body);
          const request = body as { op: string; id: string; generation?: number; cells?: { x: number; y: number; color: string }[] };
          requests.push({ from, op: request.op });
          if (request.op === "view") emit(from, snapshot(from, request.id));
          if (request.op === "paint") {
            assert.equal(request.cells?.length, 1);
            const cell = request.cells![0];
            board = applyPaint(board, request.generation!, { ...cell, seq: 1 });
            revision++;
            for (const to of [member, viewer]) {
              emit(to, {
                kind: "delta", base: 0, revision, generation: 0,
                name: "test wall", canPaint: to === member, canReset: false, canShare: false, notice: null,
                cells: [{ ...cell, seq: 1 }],
                results: to === from ? [{ id: request.id, error: null }] : [],
              });
            }
          }
    },
  });
  const painter = new WallClient(transport(member), "member");
  const spectator = new WallClient(transport(viewer), "viewer");
  await Promise.all([painter.start(), spectator.start()]);
  t.after(() => { painter.close(); spectator.close(); });
  await Promise.all([painter.apply({ kind: "view" }), spectator.apply({ kind: "view" })]);
  assert.throws(() => spectator.paint(0, 0, "#abcdef"), /not allowed/);
  painter.paint(1, 2, "#123456");
  painter.paint(1, 2, "#abcdef");
  assert.equal(painter.current?.board.cells[129].color, "#abcdef");
  assert.equal(spectator.current?.board.cells[129].color, "#000000");
  emit(viewer, snapshot(viewer), member);
  assert.equal(spectator.current?.revision, 0);

  now += 8_000;
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(spectator.current?.board.cells[129].color, "#abcdef");
  assert.equal(requests.filter(request => request.op === "paint").length, 1);
  emit(viewer, {
    kind: "delta", base: 99, revision: 100, generation: 0,
    name: "test wall", canPaint: false, canReset: false, canShare: false, cells: [], results: [],
  });
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(spectator.current?.revision, 1);
  assert.equal(requests.filter(request => request.from === viewer && request.op === "view").length, 2);
});
