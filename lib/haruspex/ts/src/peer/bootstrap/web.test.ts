import "fake-indexeddb/auto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { afterEach, expect, it, vi } from "vitest";
import { avatarHash } from "../../avatar/value.js";
import { createGenesis } from "../../devices/statement.js";
import { ed25519Signer } from "../../identity/ed25519.js";
import type { P2PIdentity } from "../../identity/types.js";
import { createMemoryRelayStore } from "../../relay/memory.js";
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
    expect(active.peer.capabilities().has("relayList")).toBe(true);
    expect(await active.peer.settings.addRelay(peerKey)).toEqual({ ok: true });
    expect(await active.peer.settings.setRelayHolding("nobody")).toEqual({ ok: true });
  } finally {
    await active.peer.close();
  }

  const fresh = bootstrap();
  await fresh.open();
  const reopened = fresh.state();
  if (reopened.phase !== "ready") throw new Error("not ready");
  try {
    expect(await reopened.peer.settings.connections()).toMatchObject({
      ok: true, value: { relays: [{ key: peerKey, policy: "use" }], holding: { holdFor: "nobody" } },
    });
    expect(await reopened.peer.settings.exportBackup()).toMatchObject({ ok: false, reason: "not_available" });
  } finally {
    await reopened.peer.close();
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

it("uses separate database prefixes and reopens without generating a second key", async () => {
  let generates = 0;
  const factory = async (secret?: Uint8Array) => {
    if (secret === undefined) generates++;
    return fakeNode(secret ?? new Uint8Array(32).fill(2));
  };
  const alpha = openWebBootstrap({ appName: "golf-alpha", middenFactory: factory });
  const beta = openWebBootstrap({ appName: "golf-beta", middenFactory: factory });

  await alpha.open();
  await alpha.createIdentity({ name: "alice" });
  await beta.open();
  await beta.createIdentity({ name: "bob" });
  await alpha.open();

  expect(generates).toBe(2);
  expect((await indexedDB.databases()).map((database) => database.name).filter(Boolean).some((name) =>
    name?.startsWith("golf-alpha-"),
  )).toBe(true);
  expect((await indexedDB.databases()).map((database) => database.name).filter(Boolean).some((name) =>
    name?.startsWith("golf-beta-"),
  )).toBe(true);

  const alphaState = alpha.state();
  const betaState = beta.state();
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
  if (state.phase === "ready") await state.peer.close();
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
  const bootstrap = openWebBootstrap({ seed: "nancy", middenFactory });
  expect(middenFactory).not.toHaveBeenCalled();
  expect(await bootstrap.open()).toEqual({ ok: true });
  const state = bootstrap.state();
  if (state.phase !== "ready") throw new Error("expected a ready cast member");
  try {
    expect(middenFactory).toHaveBeenCalledTimes(1);
    expect((await state.peer.profile.get()).name).toBe("nancy");
    expect(await bootstrap.createIdentity({ name: "replacement" })).toMatchObject({ ok: false, reason: "identity_exists" });
  } finally {
    await state.peer.close();
  }
});

it("refuses persistent storage and injected bootstrap ports before any writes or node startup", () => {
  const middenFactory = vi.fn();
  const write = vi.fn();
  const find = vi.fn();
  expect(() => openWebBootstrap({ seed: "nancy", storage: "indexeddb", middenFactory })).toThrow(
    expect.objectContaining({ code: "persistent_seed" }),
  );
  expect(() => openWebBootstrap({ seed: "nancy", middenFactory, ports: { store: { find, createIfAbsent: write } } })).toThrow(
    expect.objectContaining({ code: "seed_ports_override" }),
  );
  expect(middenFactory).not.toHaveBeenCalled();
  expect(find).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

it("lists cast names in the typed unknown-name error", () => {
  expect(() => openWebBootstrap({ seed: "nobody" })).toThrow(expect.objectContaining({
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
