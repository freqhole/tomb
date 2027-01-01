import { strict as assert } from "node:assert";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { PeerKey } from "../../../ts/src/identity/index.js";
import type { PeerSnapshot } from "../../../ts/src/peer/peer.js";
import { applyPaint, createBoard, packSnapshot } from "./board.ts";
import { WallClient, type WallTransport } from "./client.ts";
import { connectWall, followWallInvite } from "./haruspex.ts";
import { createWallSession, joinedWallRoute, selectWall, wallTargets, WALL } from "./local.ts";

async function wallTestServer(t: { after(cleanup: () => Promise<void>): void }) {
  const { createServer } = await import("../../../ts/node_modules/vite/dist/node/index.js");
  const server = await createServer({
    root: fileURLToPath(new URL("../../../ts/", import.meta.url)), configFile: false,
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, ws: false, watch: null },
  });
  t.after(() => server.close());
  return server;
}

test("only a reported local host uses the verified identity; joined walls remain selectable", () => {
  const [self, alice, carol] = ["11", "22", "33"].map(byte => `ed25519-v1:${byte.repeat(32)}` as PeerKey);
  const targets = (localAppHosts?: string[], authorities: PeerKey[] = []) => wallTargets({
    self: { id: self }, localAppHosts,
    access: {
      joinedApps: authorities.map(authority => ({ authority, app: "necropolis" })),
    },
  });
  for (const hosts of [undefined, [], ["chat"]]) {
    assert.equal(selectWall(targets(hosts, [self]), self), undefined);
    assert.deepEqual(selectWall(targets(hosts, [alice])), { authority: alice, hosted: false });
  }
  assert.equal(targets().length, 0);
  assert.equal(targets([], [alice]).length, 1);
  assert.equal(targets([], [alice, carol, alice]).length, 2);
  assert.deepEqual(selectWall(targets(["necropolis"])), { authority: self, hosted: true });
  assert.deepEqual(selectWall(targets(["necropolis"], [alice, carol]), carol), { authority: carol, hosted: false });
  assert.deepEqual(selectWall(targets(["necropolis"], [alice]), carol), { authority: self, hosted: true });
  assert.deepEqual(selectWall(targets([], [alice]), carol), { authority: alice, hosted: false });
  assert.equal(selectWall(targets(), carol, alice), undefined);
  assert.deepEqual(selectWall(targets(), alice, alice), { authority: alice, hosted: false });
});

test("legacy wall standing is not treated as necropolis standing", () => {
  assert.deepEqual(wallTargets({
    self: { id: "self" }, localAppHosts: ["wall"],
    access: { joinedApps: [{ authority: "other", app: "wall" }] },
  }), []);
});

test("wall administration uses the selected joined host's exact app", () => {
  const [phone, desktop, other] = ["11", "22", "33"].map(byte => `ed25519-v1:${byte.repeat(32)}` as PeerKey);
  const ownWall = { authority: phone, app: WALL, joined_at: 1 };
  const desktopWall = { authority: desktop, app: WALL, joined_at: 1 };
  const state: Pick<PeerSnapshot, "access" | "devices"> = {
    devices: {
      currentKey: phone, entries: [], frozen: false, retired: false, rulesTooNew: false, disputedRemovals: [], notices: [],
    },
    access: {
      knocksIn: [], knocksOut: [], consent: [], appGrants: [],
      joinedApps: [ownWall, { ...desktopWall, app: "other" }, { ...desktopWall, authority: other }, desktopWall],
    },
  };
  const target = { authority: desktop, hosted: false };
  assert.equal(joinedWallRoute(state, target), desktopWall);
  assert.equal(joinedWallRoute(state, { authority: phone, hosted: false }), undefined);
  assert.equal(joinedWallRoute(state, { ...target, hosted: true }), undefined);
  assert.equal(joinedWallRoute({ ...state, devices: { ...state.devices, frozen: true } }, target), undefined);
  assert.equal(joinedWallRoute({
    ...state, access: { ...state.access!, joinedApps: state.access!.joinedApps!.filter(row => row !== desktopWall) },
  }, target), undefined);
});

test("the cast link reader only uses the necropolis manifest entry", async t => {
  const server = await wallTestServer(t);
  const { castWallLink } = await server.ssrLoadModule(fileURLToPath(new URL("./link.ts", import.meta.url))) as typeof import("./link.ts");
  const link = `ed25519-v1:${"22".repeat(32)}`;
  const legacy = { link: `ed25519-v1:${"11".repeat(32)}` };
  let apps: Record<string, { link: string }> = { wall: legacy };
  t.mock.method(globalThis, "fetch", async () => Response.json({ v: 1, apps }));
  assert.equal(await castWallLink(), undefined);
  apps = { ...apps, necropolis: { link } };
  assert.equal(await castWallLink(), link);
});

test("an explicit viewer join selects the admitted wall over the viewer's own wall", async () => {
  const snapshot = { self: { id: "self" }, localAppHosts: ["necropolis"], access: {
    joinedApps: [] as { authority: string; app: string }[],
  } };
  let preferred: string | undefined;
  const source = followWallInvite({
    async inspect(text) {
      if (text === "malformed") return null;
      return {
        resource: "necropolis", role: "viewer",
        async join({ befriend }) {
          assert.equal(befriend, false);
          if (text === "used") return { status: "used" };
          snapshot.access.joinedApps.push({ authority: text, app: "necropolis" });
          return { status: "joined", role: "viewer" };
        },
      };
    },
  }, text => { preferred = text; });
  const selected = () => selectWall(wallTargets(snapshot), preferred);
  assert.equal(await source.inspect("malformed"), null);
  assert.deepEqual(await (await source.inspect("used"))?.join({ befriend: false }), { status: "used" });
  const viewer = await source.inspect("inviter");
  assert.deepEqual(snapshot.access.joinedApps, []);
  assert.equal(preferred, undefined);
  assert.deepEqual(selected(), { authority: "self", hosted: true });
  assert.deepEqual(await viewer?.join({ befriend: false }), { status: "joined", role: "viewer" });
  assert.deepEqual(selected(), { authority: "inviter", hosted: false });
});

test("a hosted wall calls the local bridge directly and refreshes on changes", async t => {
  const board = packSnapshot(createBoard("black"));
  let changed: (() => void) | undefined;
  let revision = 0;
  const calls: unknown[] = [];
  const client = await connectWall({
    subscribe(listener) {
      assert.equal(changed, undefined);
      changed = listener;
      return () => { changed = undefined; };
    },
    as() { throw new Error("attempted app-data self-send"); },
    async callLocalApp(app, body) {
      calls.push({ app, op: body.op });
      return { ok: true, value: { kind: "snapshot", board, revision, name: "mine",
        canPaint: true, canReset: true, canShare: true } };
    },
  }, { authority: "self", hosted: true }, "me");
  t.after(() => client.close());
  assert.equal((await client.apply({ kind: "view" })).name, "mine");
  revision++;
  changed?.();
  await Promise.resolve();
  assert.equal(client.current?.revision, 1);
  assert.deepEqual(calls, [{ app: "necropolis", op: "view" }, { app: "necropolis", op: "view" }]);
  client.close();
  assert.equal(changed, undefined);
});

test("painting asks for status consent once and sets the status only after consent and activity", async t => {
  let now = 1_000;
  t.mock.method(Date, "now", () => now);
  const core = { granted: false, activity: false, status: null as string | null };
  const asked: unknown[] = [];
  const writes: unknown[] = [];
  const board = packSnapshot(createBoard("black"));
  const client = await connectWall({
    subscribe: () => () => {},
    async callLocalApp(_app, body) {
      return { ok: true, value: { kind: "snapshot", board, revision: body.op === "paint" ? 1 : 0, name: "mine",
        canPaint: true, canReset: true, canShare: true } };
    },
    as: () => ({
      send: () => { throw new Error("attempted app-data self-send"); },
      subscribe: () => { throw new Error("attempted app-data self-send"); },
      async setStatus(status) {
        writes.push(status);
        if (!core.granted) return { ok: false, decision: "needs_prompt" };
        if (!core.activity) return { ok: false, reason: "unavailable" };
        core.status = status?.text ?? null;
        return { ok: true };
      },
    }),
    apps: {
      async register(app) { asked.push(app); return { ok: true }; },
      async request(app, scopes, reason) {
        asked.push({ app, scopes, reason });
        return { ok: true, value: { id: "consent-1", status: "pending" } };
      },
    },
  }, { authority: "self", hosted: true }, "me");
  t.after(() => client.close());
  const paint = async () => {
    now += 8_000;
    await client.apply({ kind: "paint", x: 0, y: 0, color: "#123456", generation: 0 });
    await new Promise(resolve => setTimeout(resolve, 10));
  };
  await client.apply({ kind: "view" });
  assert.equal(writes.length, 0);
  await paint();
  await paint();
  assert.deepEqual(asked, [{ id: "necropolis", name: "necropolis" }, { app: "necropolis", scopes: { read: [], write: [{ kind: "action", name: "status:write" }] },
    reason: "show \"painting the wall\" as your status while you paint" }]);
  core.granted = true;
  await paint();
  assert.equal(core.status, null);
  core.activity = true;
  await paint();
  assert.equal(core.status, "painting the wall");
  assert.deepEqual(writes.at(-1), { text: "painting the wall", clearAt: now + 5 * 60_000 });
  const settled = writes.length;
  await paint();
  assert.equal(writes.length, settled);
  // a revoke in settings clears the status in core; the wall does not ask again this session.
  Object.assign(core, { granted: false, status: null });
  now += 60_000;
  await paint();
  assert.equal(writes.length, settled + 1);
  assert.equal(core.status, null);
  assert.equal(asked.length, 2);
});

test("the bridge forwards for the next selected wall only after teardown", async t => {
  const server = await wallTestServer(t);
  const { createRemotePeer } = await server.ssrLoadModule("/src/peer/remote.ts") as typeof import("../../../ts/src/peer/remote.js");
  const calls: string[] = [];
  let finish!: () => void;
  const closing = new Promise<void>(resolve => { finish = resolve; });
  const key = `ed25519-v1:${"01".repeat(32)}`;
  let localAppHosts: string[] | undefined;
  const peer = createRemotePeer({
    async call({ method }) {
      if (method === "snapshot") return { ok: true, value: {
        key, deviceKey: `ed25519-v1:${"02".repeat(32)}`, name: "me", localAppHosts,
        edges: [], online: [], pendingRequests: [], outboundRequests: [], findings: [], audience: "friends", reachability: "friends",
      } };
      calls.push(method);
      if (method === "app_unsubscribe") await closing;
      return { ok: true, value: null };
    },
    onEvent: () => () => {},
  });
  assert.deepEqual(wallTargets(await peer.snapshot()), []);
  localAppHosts = ["necropolis"];
  assert.deepEqual(wallTargets(await peer.snapshot()), [{ authority: key, hosted: true }]);
  const first = await connectWall(peer, { authority: "first", hosted: false }, "me");
  first.close();
  const next = connectWall(peer, { authority: "next", hosted: false }, "me");
  try {
    assert.deepEqual(calls, ["app_subscribe", "app_unsubscribe"]);
  } finally {
    finish();
    (await next).close();
  }
  assert.deepEqual(calls, ["app_subscribe", "app_unsubscribe", "app_subscribe", "app_unsubscribe"]);
});

test("switching a wall serializes subscriptions and never publishes a stale open", async () => {
  const live = new Set<string>();
  const published: string[] = [];
  const open = (name: string) => {
    assert.equal(live.size, 0);
    live.add(name);
    return { name, close: () => { live.delete(name); } };
  };
  const select = createWallSession<ReturnType<typeof open>>(client => {
    if (client) published.push(client.name);
  }, error => { throw error; });
  let finish!: () => void;
  const wait = new Promise<void>(resolve => { finish = resolve; });
  void select(async () => {
    const client = open("viewer");
    await wait;
    return client;
  });
  await Promise.resolve();
  assert.deepEqual([...live], ["viewer"]);
  const switched = select(async () => open("member"));
  finish();
  await switched;
  assert.deepEqual(published, ["member"]);
  assert.deepEqual([...live], ["member"]);
  await select();
  assert.equal(live.size, 0);
});

test("closing a wall cancels the request before a transport send finishes", async () => {
  let finish!: () => void;
  const sending = new Promise<void>(resolve => { finish = resolve; });
  const client = new WallClient({ subscribe: async () => () => {}, send: () => sending }, "me");
  await client.start();
  const view = client.apply({ kind: "view" });
  client.close();
  try {
    await assert.rejects(view, /wall closed/);
  } finally {
    finish();
  }
});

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
    listeners.get(to)?.({ app: "necropolis", from, body });
  const snapshot = (to: PeerKey, id?: string) => ({
    kind: "snapshot", board: packSnapshot(board), revision, name: "test wall",
    canPaint: to === member, canReset: false, canShare: false, notice: null,
    results: id ? [{ id, error: null }] : [],
  });
  const transport = (from: PeerKey): WallTransport => ({
    async subscribe(listener) {
      listeners.set(from, message => {
        if (message.from === authority && message.app === "necropolis") listener(message.body);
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
