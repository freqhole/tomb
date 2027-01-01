import "fake-indexeddb/auto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { afterEach, expect, it, vi } from "vitest";
import { avatarHash } from "../../avatar/value.js";
import { createGenesis } from "../../devices/statement.js";
import { ed25519Signer } from "../../identity/ed25519.js";
import type { P2PIdentity } from "../../identity/types.js";
import type { LocalPeer } from "../api.js";
import { createMemoryRelayStore } from "../../relay/memory.js";
import { castSeed } from "../../testing/world/seed.js";
import type { BootstrapMaterial } from "./bootstrap.js";
import { openWebBootstrap } from "./web.js";

afterEach(async () => {
  vi.unstubAllGlobals();
  const databases = await indexedDB.databases();
  await Promise.all(databases.map((database) => new Promise<void>((resolve) => {
    if (!database.name) return resolve();
    const request = indexedDB.deleteDatabase(database.name);
    request.onsuccess = () => resolve();
    request.onerror = () => resolve();
  })));
});

function fakeNode(seed: Uint8Array) {
  const nodeId = bytesToHex(ed25519.getPublicKey(seed));
  return {
    node_id: () => nodeId,
    secret_key: () => Uint8Array.from(seed),
    async open_bi() { throw new Error("no test dial"); },
    async accept() { return null; },
  };
}

it.each([true, false])("requests persistent browser storage and reports refusal (granted: %s)", async granted => {
  const persist = vi.fn(async () => granted);
  vi.stubGlobal("navigator", { storage: { persist } });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const bootstrap = openWebBootstrap({ appName: "persistent-storage", chat: false, middenFactory: seed => fakeNode(seed!) });
    expect(await bootstrap.open()).toEqual({ ok: true });
    expect(bootstrap.state()).toEqual({ phase: "empty" });
    expect(await bootstrap.createIdentity({ name: "stored" })).toEqual({ ok: true });
    const state = bootstrap.state();
    if (state.phase !== "ready") throw new Error("not ready");
    await state.peer.close();
    expect(persist).toHaveBeenCalledOnce();
    if (granted) expect(warn).not.toHaveBeenCalled();
    else expect(warn).toHaveBeenCalledWith("[hx peer.bootstrap.web.storage-persistence-refused] browser refused persistent storage");
  } finally {
    warn.mockRestore();
  }
});

it("remembers the first persistence request across web bootstraps on the same origin", async () => {
  const stored = new Map<string, string>();
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => { stored.set(key, value); },
    },
  });
  const persist = vi.fn(async () => false);
  vi.stubGlobal("navigator", { storage: { persist } });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const middenFactory = (seed?: Uint8Array) => fakeNode(seed!);
  try {
    expect(await openWebBootstrap({ storage: "memory", middenFactory }).open()).toEqual({ ok: true });
    expect(persist).not.toHaveBeenCalled();
    expect(await openWebBootstrap({ appName: "first-web-app", middenFactory }).open()).toEqual({ ok: true });
    expect(await openWebBootstrap({ appName: "other-web-app", middenFactory }).open()).toEqual({ ok: true });
    expect(persist).toHaveBeenCalledOnce();
  } finally {
    warn.mockRestore();
  }
});

it("keeps a second tab from opening the node and reuses the identity on reload", async () => {
  const held = new Set<string>();
  const request = async (name: string, options: LockOptions | ((lock: Lock) => unknown), callback?: (lock: Lock | null) => unknown) => {
    const use = typeof options === "function" ? options : callback!;
    if (held.has(name)) {
      if (typeof options === "function" || !options.ifAvailable) throw new Error("unexpected queued lock");
      return callback!(null);
    }
    held.add(name);
    try {
      return await use({ name, mode: "exclusive" });
    } finally {
      held.delete(name);
    }
  };
  vi.stubGlobal("navigator", { locks: { request }, storage: { persist: async () => true } });
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const middenFactory = vi.fn((seed?: Uint8Array) => ({
    ...fakeNode(seed!), async accept() { return new Promise<null>(() => {}); },
  }));
  const open = async (appName: string) => {
    const bootstrap = openWebBootstrap({ appName, stores: { identity: "shared-browser-identity" }, chat: false, middenFactory });
    expect(await bootstrap.open()).toEqual({ ok: true });
    if (bootstrap.state().phase === "empty") expect(await bootstrap.createIdentity({ name: "one identity" })).toEqual({ ok: true });
    const state = bootstrap.state();
    if (state.phase !== "ready") throw new Error("not ready");
    return state.peer;
  };
  const peers = [];
  try {
    const first = await open("first-tab");
    peers.push(first);
    await vi.waitFor(async () => expect((await first.snapshot()).connection).toBe("online"));

    const second = await open("second-tab");
    peers.push(second);
    expect(second.key).toBe(first.key);
    await vi.waitFor(async () => expect((await second.snapshot()).connection).toBe("offline"));
    expect(middenFactory).toHaveBeenCalledOnce();

    await first.close();
    const reloaded = await open("first-tab");
    peers.push(reloaded);
    expect(reloaded.key).toBe(first.key);
    await vi.waitFor(async () => expect((await reloaded.snapshot()).connection).toBe("online"));
    expect(middenFactory).toHaveBeenCalledTimes(2);
  } finally {
    await Promise.all(peers.map(peer => peer.close()));
    error.mockRestore();
  }
});


it("reopens relay settings through a fresh browser bootstrap with the same identity", async () => {
  const peerKey = ed25519Signer(new Uint8Array(32).fill(45)).key;
  const bootstrap = () => openWebBootstrap({
    appName: "relay-settings",
    middenFactory: (secret) => fakeNode(secret ?? new Uint8Array(32).fill(44)),
    relay: { store: createMemoryRelayStore() },
  });
  const first = bootstrap();
  await first.open();
  await first.createIdentity({ name: "relay settings" });
  const active = first.state();
  if (active.phase !== "ready") throw new Error("not ready");
  try {
    expect(active.peer.capabilities().has("relayUse")).toBe(true);
    await active.peer.apps.register({ id: "garden", name: "garden", relay: { key: peerKey } });
    expect(await active.peer.apps.setRelayUse("garden", "off")).toEqual({ ok: true });
  } finally {
    await active.peer.close();
  }

  const fresh = bootstrap();
  await fresh.open();
  const reopened = fresh.state();
  if (reopened.phase !== "ready") throw new Error("not ready");
  try {
    expect(reopened.peer.capabilities().has("relayUse")).toBe(true);
  } finally {
    await reopened.peer.close();
  }
});

it("stores an app-qualified knock and reopens it through a fresh browser bootstrap", async () => {
  const target = ed25519Signer(new Uint8Array(32).fill(46)).key;
  const bootstrap = () => openWebBootstrap({
    appName: "knock-persistence",
    middenFactory: (secret) => fakeNode(secret ?? new Uint8Array(32).fill(47)),
  });
  const first = bootstrap();
  await first.open();
  await first.createIdentity({ name: "knock requester" });
  const active = first.state();
  if (active.phase !== "ready") throw new Error("not ready");
  try {
    const result = await (active.peer as LocalPeer).access.knockForApp(
      "wall", target, { kind: "resource", resourceId: "wall", requestedRole: "viewer" }, "hello",
    );
    expect(result).toMatchObject({ ok: false, reason: "unreachable" });
    expect((await active.peer.snapshot()).access?.knocksOut).toEqual([
      expect.objectContaining({
        nodeId: target,
        scope: { kind: "resource", resourceId: "wall", requestedRole: "viewer" },
        message: "hello",
        status: "pending",
        metadata: expect.objectContaining({ app: "wall", intent: expect.anything() }),
      }),
    ]);
  } finally {
    await active.peer.close();
  }

  const reopened = bootstrap();
  await reopened.open();
  const state = reopened.state();
  if (state.phase !== "ready") throw new Error("not reopened");
  try {
    expect((await state.peer.snapshot()).access?.knocksOut).toEqual([
      expect.objectContaining({
        nodeId: target,
        scope: { kind: "resource", resourceId: "wall", requestedRole: "viewer" },
        message: "hello",
        status: "pending",
        // the signed intent fixed at creation survives a fresh bootstrap.
        metadata: expect.objectContaining({ app: "wall", intent: expect.anything() }),
      }),
    ]);
  } finally {
    await state.peer.close();
  }
});

it("opens empty storage without generating or starting a node", async () => {
  let generates = 0;
  const bootstrap = openWebBootstrap({
    appName: "golf-fresh",
    async middenFactory() {
      generates++;
      return fakeNode(new Uint8Array(32).fill(1));
    },
  });

  expect(await bootstrap.open()).toEqual({ ok: true });
  expect(bootstrap.state()).toEqual({ phase: "empty" });
  expect(generates).toBe(0);
});

it("keeps identity setup local until the first snapshot starts the transport", async () => {
  let starts = 0;
  const factory = async (secret?: Uint8Array) => {
    starts++;
    if (secret === undefined) throw new Error("expected the saved secret key");
    return { ...fakeNode(secret), async accept() { return new Promise<null>(() => {}); } };
  };
  const alpha = openWebBootstrap({ appName: "golf-alpha", middenFactory: factory });
  const beta = openWebBootstrap({ appName: "golf-beta", middenFactory: factory });

  await alpha.open();
  await alpha.createIdentity({ name: "alice" });
  await beta.open();
  await beta.createIdentity({ name: "bob" });
  await alpha.open();

  expect(starts).toBe(0);
  expect((await indexedDB.databases()).map((database) => database.name).filter(Boolean).some((name) =>
    name?.startsWith("golf-alpha-"),
  )).toBe(true);
  expect((await indexedDB.databases()).map((database) => database.name).filter(Boolean).some((name) =>
    name?.startsWith("golf-beta-"),
  )).toBe(true);

  const alphaState = alpha.state();
  const betaState = beta.state();
  if (alphaState.phase === "ready") {
    let changed = false;
    const unsubscribe = alphaState.peer.subscribe(() => { changed = true; });
    expect((await alphaState.peer.snapshot()).connection).toBe("connecting");
    await vi.waitFor(() => expect(starts).toBe(1));
    await vi.waitFor(async () => expect((await alphaState.peer.snapshot()).connection).toBe("online"));
    await vi.waitFor(() => expect(changed).toBe(true));
    unsubscribe();
  }
  if (betaState.phase === "ready") {
    expect((await betaState.peer.snapshot()).connection).toBe("connecting");
    await vi.waitFor(() => expect(starts).toBe(2));
  }
  if (alphaState.phase === "ready") await alphaState.peer.close();
  if (betaState.phase === "ready") await betaState.peer.close();
});

it("moves only the overridden identity store", async () => {
  const bootstrap = openWebBootstrap({
    appName: "golf-override",
    stores: { identity: "golf-custom-identity" },
    async middenFactory(secret) {
      return fakeNode(secret ?? new Uint8Array(32).fill(3));
    },
  });

  await bootstrap.open();
  await bootstrap.createIdentity({ name: "carol" });
  const names = (await indexedDB.databases()).map((database) => database.name);
  expect(names).toContain("golf-custom-identity");
  expect(names.some((name) => name === "golf-override-identity")).toBe(false);

  const state = bootstrap.state();
  if (state.phase === "ready") await state.peer.close();
});

it("uses memory stores without touching IndexedDB", async () => {
  vi.stubGlobal("indexedDB", new Proxy({}, {
    get() { throw new Error("IndexedDB must not be accessed in memory mode"); },
  }));
  const bootstrap = openWebBootstrap({
    appName: "golf-memory",
    storage: "memory",
    stores: {
      identity: "ignored-identity",
      social: "ignored-social",
      devices: "ignored-devices",
      avatar: "ignored-avatar",
    },
    async middenFactory(secret) {
      return fakeNode(secret ?? new Uint8Array(32).fill(4));
    },
  });

  expect(await bootstrap.open()).toEqual({ ok: true });
  expect(await bootstrap.createIdentity({ name: "memory-user" })).toEqual({ ok: true });

  const state = bootstrap.state();
  if (state.phase !== "ready") throw new Error("not ready");
  const target = ed25519Signer(new Uint8Array(32).fill(48)).key;
  expect(await (state.peer as LocalPeer).access.knockForApp(
    "wall", target, { kind: "resource", resourceId: "wall" },
  )).toMatchObject({ ok: false, reason: "unreachable" });
  expect((await state.peer.snapshot()).access?.knocksOut).toEqual([
    expect.objectContaining({ nodeId: target, metadata: expect.objectContaining({ app: "wall" }), status: "pending" }),
  ]);
  await state.peer.close();
});

it("states the app display name and page host in this device's private appearance", async () => {
  vi.stubGlobal("location", { host: "example.com:5173" });
  const bootstrap = openWebBootstrap({
    appName: "hello-web", appDisplayName: "haruspex", storage: "memory", chat: false,
    middenFactory: async (secret) => fakeNode(secret ?? new Uint8Array(32).fill(6)),
  });
  expect(await bootstrap.open()).toEqual({ ok: true });
  expect(await bootstrap.createIdentity({ name: "app-user" })).toEqual({ ok: true });
  const state = bootstrap.state();
  if (state.phase !== "ready") throw new Error("not ready");
  try {
    await vi.waitFor(async () => expect((await state.peer.snapshot()).devices.entries)
      .toMatchObject([{ isCurrent: true, appLabel: { name: "haruspex", host: "example.com:5173" } }]));
  } finally {
    await state.peer.close();
  }
});

it("keeps memory identity for reopen within one bootstrap", async () => {
  const bootstrap = openWebBootstrap({
    appName: "golf-memory-reopen",
    storage: "memory",
    async middenFactory(secret) {
      return fakeNode(secret ?? new Uint8Array(32).fill(5));
    },
  });

  await bootstrap.open();
  expect(await bootstrap.createIdentity({ name: "persistent" })).toEqual({ ok: true });
  const first = bootstrap.state();
  if (first.phase === "ready") await first.peer.close();

  expect(await bootstrap.open()).toEqual({ ok: true });
  expect(bootstrap.state().phase).toBe("ready");
  expect(await bootstrap.createIdentity({ name: "replacement" })).toEqual({ ok: false, reason: "identity_exists" });
  const reopened = bootstrap.state();
  if (reopened.phase === "ready") await reopened.peer.close();
});

it("reopens a legacy identity with its first-run answers", async () => {
  const seed = new Uint8Array(32).fill(6);
  const signer = ed25519Signer(seed);
  // created before the answers were written: only the material carries them.
  const material: BootstrapMaterial<P2PIdentity> = {
    kind: "created",
    key: { secret_key: seed, node_id: fakeNode(seed).node_id(), created_at: 0 },
    identity: signer.key,
    ops: [await createGenesis(signer)],
    profile: { name: "legacy", settings: { presenceAudience: "nobody", reachability: "nobody", requests: "not_allowed" } },
  };
  const bootstrap = openWebBootstrap({
    appName: "golf-legacy",
    storage: "memory",
    ports: { store: { find: async () => material, createIfAbsent: async () => ({ ok: false, reason: "identity_exists" }) } },
    async middenFactory(secret) {
      return fakeNode(secret ?? seed);
    },
  });

  expect(await bootstrap.open()).toEqual({ ok: true });
  const state = bootstrap.state();
  if (state.phase !== "ready") throw new Error("expected a ready peer");
  const { presence, reachability, requests } = await state.peer.settings.get();
  expect({ presence, reachability, requests }).toEqual({ presence: "nobody", reachability: "nobody", requests: "not_allowed" });
  await state.peer.close();
});

it("opens memory bootstrap chat while wasm sealing loads in the background", async () => {
  const factory = async (secret?: Uint8Array) => fakeNode(secret ?? new Uint8Array(32).fill(7));
  const bootstrap = openWebBootstrap({ appName: "golf-chat-status", storage: "memory", middenFactory: factory });
  expect(await bootstrap.open()).toEqual({ ok: true });
  expect(await bootstrap.createIdentity({ name: "chat-user" })).toEqual({ ok: true });
  const state = bootstrap.state();
  if (state.phase !== "ready") throw new Error("expected a ready peer");
  const snapshot = await state.peer.snapshot();
  expect(snapshot.chat.sealStatus).toBe("loading");
  await vi.waitFor(async () => {
    expect((await state.peer.snapshot()).chat.sealStatus).toBe("ready");
  });
  await state.peer.close();
});

it("returns the first local snapshot while transport startup never resolves", async () => {
  let starts = 0;
  const bootstrap = openWebBootstrap({
    appName: "golf-hung-transport",
    storage: "memory",
    middenFactory() {
      starts++;
      return new Promise(() => {});
    },
  });
  await bootstrap.open();
  expect(await bootstrap.createIdentity({ name: "local-first" })).toEqual({ ok: true });
  const state = bootstrap.state();
  if (state.phase !== "ready") throw new Error("expected a ready peer");

  const snapshot = await Promise.race([
    state.peer.snapshot(),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("snapshot waited for transport")), 1000)),
  ]);
  expect(snapshot.connection).toBe("connecting");
  await vi.waitFor(() => expect(starts).toBe(1));
  await state.peer.close();
});

it("cancels a scheduled transport start when the peer closes", async () => {
  const middenFactory = vi.fn(async (secret?: Uint8Array) => fakeNode(secret ?? new Uint8Array(32).fill(9)));
  const bootstrap = openWebBootstrap({
    appName: "golf-close-before-start",
    storage: "memory",
    chat: false,
    middenFactory,
  });
  await bootstrap.open();
  await bootstrap.createIdentity({ name: "close-before-start" });
  const state = bootstrap.state();
  if (state.phase !== "ready") throw new Error("expected a ready peer");

  await state.peer.snapshot();
  await state.peer.close();
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(middenFactory).not.toHaveBeenCalled();
});

it("frees a node that finishes opening after its peer closes", async () => {
  let resolveNode: ((node: ReturnType<typeof fakeNode> & { free(): void }) => void) | undefined;
  let savedSecret: Uint8Array | undefined;
  const accept = vi.fn(async () => null);
  const free = vi.fn();
  const middenFactory = vi.fn((secret?: Uint8Array) => {
    savedSecret = secret;
    return new Promise<ReturnType<typeof fakeNode> & { free(): void }>((resolve) => {
      resolveNode = resolve;
    });
  });
  const bootstrap = openWebBootstrap({
    appName: "golf-close-during-start",
    storage: "memory",
    chat: false,
    middenFactory,
  });
  await bootstrap.open();
  await bootstrap.createIdentity({ name: "close-during-start" });
  const state = bootstrap.state();
  if (state.phase !== "ready") throw new Error("expected a ready peer");

  await state.peer.snapshot();
  await vi.waitFor(() => expect(middenFactory).toHaveBeenCalledTimes(1));
  await state.peer.close();
  resolveNode?.({ ...fakeNode(savedSecret!), accept, free });
  await vi.waitFor(() => expect(free).toHaveBeenCalledTimes(1));

  expect(accept).not.toHaveBeenCalled();
});

it("reports transport startup failure through offline status and change events", async () => {
  const failure = new Error("transport startup failed for test");
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const middenFactory = vi.fn(async () => { throw failure; });
  const bootstrap = openWebBootstrap({
    appName: "golf-start-failure",
    storage: "memory",
    chat: false,
    middenFactory,
  });
  await bootstrap.open();
  await bootstrap.createIdentity({ name: "start-failure" });
  const state = bootstrap.state();
  if (state.phase !== "ready") throw new Error("expected a ready peer");
  const changed = vi.fn();
  state.peer.subscribe(changed);

  await state.peer.snapshot();
  await state.peer.snapshot();
  await vi.waitFor(async () => {
    expect((await state.peer.snapshot()).connection).toBe("offline");
  });

  expect(middenFactory).toHaveBeenCalledTimes(1);
  expect(changed).toHaveBeenCalled();
  expect(log).toHaveBeenCalledWith("[hx peer.assemble.transport-start] transport startup failed");
  await state.peer.close();
  log.mockRestore();
});

it("starts the transport for an invite redeemed before any snapshot and dials once it is online", async () => {
  const open_bi = vi.fn(async () => { throw new Error("no test dial"); });
  const middenFactory = vi.fn(async (secret?: Uint8Array) => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { ...fakeNode(secret!), open_bi, accept: () => new Promise<null>(() => {}) };
  });
  const bootstrap = openWebBootstrap({ appName: "first-run-invite", storage: "memory", chat: false, middenFactory });
  await bootstrap.open();
  await bootstrap.createIdentity({ name: "first-joiner" });
  const state = bootstrap.state();
  if (state.phase !== "ready") throw new Error("expected a ready peer");
  const authority = ed25519Signer(new Uint8Array(32).fill(3)).key;

  expect(await (state.peer as LocalPeer).invites.redeem({ authority, resource: "wall", code: "secret_invite_12345" }))
    .toEqual({ status: "unreachable" });
  expect(middenFactory).toHaveBeenCalledOnce();
  expect(open_bi).toHaveBeenCalledOnce();
  await state.peer.close();
});

it("chat false leaves chat unavailable", async () => {
  const factory = async (secret?: Uint8Array) => fakeNode(secret ?? new Uint8Array(32).fill(8));
  const bootstrap = openWebBootstrap({
    appName: "golf-chat-off", storage: "memory", chat: false, middenFactory: factory,
  });
  await bootstrap.open();
  await bootstrap.createIdentity({ name: "chat-off-user" });
  const state = bootstrap.state();
  if (state.phase !== "ready") throw new Error("expected a ready peer");
  expect((await state.peer.snapshot()).chat.sealStatus).toBe("unavailable");
  await state.peer.close();
});

it("looks up a backup with a fresh in-memory identity", async () => {
  const middenFactory = vi.fn((secret?: Uint8Array) => fakeNode(secret!));
  const bootstrap = openWebBootstrap({
    appName: "backup-lookup", storage: "memory", chat: false, middenFactory,
    relay: { store: createMemoryRelayStore() },
  });
  await bootstrap.open();
  const code = "haruspex-recovery:1:VX0T-TKXX-R9YP-DEK2-3SCY-XYGJ-1YAA-GRS7-8EDY-895B-PW66-3QPH-FW7G-AD2R@ed25519-v1:6e7a1cdd29b0b78fd13af4c5598feff4ef2a97166e3ca6f2e4fbfccd80505bf1";
  expect(await bootstrap.findBackupCopy(code)).toMatchObject({ ok: false });
  expect(middenFactory).toHaveBeenCalledOnce();
  expect(bootstrap.state()).toEqual({ phase: "empty" });
  expect(await bootstrap.createIdentity({ name: "restored" })).toEqual({ ok: true });
  const state = bootstrap.state();
  if (state.phase !== "ready") throw new Error("expected a ready peer");
  await state.peer.snapshot();
  await vi.waitFor(() => expect(middenFactory).toHaveBeenCalledTimes(2));
  expect(middenFactory.mock.calls[0][0]).not.toEqual(middenFactory.mock.calls[1][0]);
  await state.peer.close();
});

it("isolates separate memory bootstraps", async () => {
  const factory = async (secret?: Uint8Array) => fakeNode(secret ?? new Uint8Array(32).fill(6));
  const alpha = openWebBootstrap({ appName: "golf-memory-alpha", storage: "memory", middenFactory: factory });
  const beta = openWebBootstrap({ appName: "golf-memory-beta", storage: "memory", middenFactory: factory });

  await alpha.open();
  await beta.open();
  expect(await alpha.createIdentity({ name: "alpha-user" })).toEqual({ ok: true });
  expect(await beta.createIdentity({ name: "beta-user" })).toEqual({ ok: true });

  const alphaState = alpha.state();
  const betaState = beta.state();
  if (alphaState.phase === "ready") await alphaState.peer.close();
  if (betaState.phase === "ready") await betaState.peer.close();
});

it("opens directly as a cast member without accessing IndexedDB", async () => {
  vi.stubGlobal("indexedDB", new Proxy({}, {
    get() { throw new Error("a seed must not access IndexedDB"); },
  }));
  const middenFactory = vi.fn((seed?: Uint8Array) => {
    if (!seed) throw new Error("expected a derived seed");
    return fakeNode(seed);
  });
  const bootstrap = openWebBootstrap({ seed: castSeed("nancy"), middenFactory });
  expect(middenFactory).not.toHaveBeenCalled();
  expect(await bootstrap.open()).toEqual({ ok: true });
  const state = bootstrap.state();
  if (state.phase !== "ready") throw new Error("expected a ready cast member");
  try {
    expect(middenFactory).not.toHaveBeenCalled();
    expect((await state.peer.profile.get()).name).toBe("nancy");
    expect(await bootstrap.createIdentity({ name: "replacement" })).toMatchObject({ ok: false, reason: "identity_exists" });
    await state.peer.snapshot();
    await vi.waitFor(() => expect(middenFactory).toHaveBeenCalledTimes(1));
  } finally {
    await state.peer.close();
  }
});

it("opens with an injected seed before starting the transport", async () => {
  const secret = new Uint8Array(32).fill(42);
  const finish = vi.fn(async () => {});
  const populate = vi.fn(async () => ({ finish }));
  const middenFactory = vi.fn(() => fakeNode(secret));
  const bootstrap = openWebBootstrap({
    seed: { secret: () => secret, profile: () => ({ name: "custom" }), populate },
    middenFactory,
    chat: false,
  });
  expect(await bootstrap.open()).toEqual({ ok: true });
  expect(populate).toHaveBeenCalledOnce();
  expect(finish).toHaveBeenCalledOnce();
  expect(middenFactory).not.toHaveBeenCalled();
  const state = bootstrap.state();
  if (state.phase !== "ready") throw new Error("expected a ready peer");
  expect((await state.peer.profile.get()).name).toBe("custom");
  await state.peer.close();
});

it("reopens a seeded peer without replacing its social state", async () => {
  const bootstrap = openWebBootstrap({ seed: castSeed("nancy"), chat: false, middenFactory: (secret) => fakeNode(secret!) });
  expect(await bootstrap.open()).toEqual({ ok: true });
  const first = bootstrap.state();
  if (first.phase !== "ready") throw new Error("expected a ready peer");
  const friend = (await first.peer.snapshot()).friends.groups[0].friends[0];
  expect(await first.peer.manageFriend(friend.person.id, "alias", "a friend")).toEqual({ ok: true });
  const removed = (await first.peer.snapshot()).friends.groups[0].friends[1];
  expect(await first.peer.manageFriend(removed.person.id, "remove")).toEqual({ ok: true });
  const before = await first.peer.snapshot();
  await first.peer.close();
  expect(await bootstrap.open()).toEqual({ ok: true });
  const reopened = bootstrap.state();
  if (reopened.phase !== "ready") throw new Error("expected a reopened peer");
  expect((await reopened.peer.snapshot()).friends).toEqual(before.friends);
  await reopened.peer.close();
});

it("refuses persistent storage and injected bootstrap ports before any writes or node startup", () => {
  const middenFactory = vi.fn();
  const write = vi.fn();
  const find = vi.fn();
  expect(() => openWebBootstrap({ seed: castSeed("nancy"), storage: "indexeddb", middenFactory })).toThrow(
    expect.objectContaining({ code: "persistent_seed" }),
  );
  expect(() => openWebBootstrap({ seed: castSeed("nancy"), middenFactory, ports: { store: { find, createIfAbsent: write } } })).toThrow(
    expect.objectContaining({ code: "seed_ports_override" }),
  );
  expect(middenFactory).not.toHaveBeenCalled();
  expect(find).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

it("lists cast names in the typed unknown-name error", () => {
  expect(() => castSeed("nobody")).toThrow(expect.objectContaining({
    code: "unknown_cast_name", message: expect.stringContaining("nancy, sluggo, fritzi, rollo"),
  }));
});

it("stores the first-run avatar and accent and reopens with them", async () => {
  const picture = "data:image/png;base64,AA==";
  const middenFactory = async (secret?: Uint8Array) => fakeNode(secret ?? new Uint8Array(32).fill(8));
  const first = openWebBootstrap({ appName: "golf-first-run", middenFactory });
  await first.open();
  expect(await first.createIdentity({ name: "nancy", avatar: picture, accent: 7 })).toEqual({ ok: true });
  const created = first.state();
  if (created.phase !== "ready") throw new Error("not ready");
  await created.peer.close();

  const again = openWebBootstrap({ appName: "golf-first-run", middenFactory });
  expect(await again.open()).toEqual({ ok: true });
  const reopened = again.state();
  if (reopened.phase !== "ready") throw new Error("not reopened");
  expect(await reopened.peer.profile.get()).toMatchObject({ name: "nancy", accent: 7, avatar: avatarHash(picture) });
  expect((await reopened.peer.snapshot()).self.avatar).toBeDefined();
  await reopened.peer.close();
});
