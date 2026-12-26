import { expect, it, vi } from "vitest";
import { createBootstrapTestPorts } from "../../testing/bootstrap/ports.js";
import { createBootstrap } from "./bootstrap.js";

it("reports capabilities without opening storage and refuses unavailable links", async () => {
  const { ports } = createBootstrapTestPorts("nancy");
  const find = vi.fn(ports.store.find);
  const bootstrap = createBootstrap({ ...ports, store: { ...ports.store, find }, link: undefined });
  expect(bootstrap.capabilities()).toEqual({ connectExisting: false, restore: false });
  expect(find).not.toHaveBeenCalled();
  expect(await bootstrap.open()).toEqual({ ok: true });
  expect(await bootstrap.connectExisting()).toEqual({ ok: false, reason: "link_unavailable" });
  expect(await bootstrap.confirmLink(true)).toEqual({ ok: false, reason: "busy" });
  expect(await bootstrap.cancel()).toEqual({ ok: true });
  expect(bootstrap.state()).toEqual({ phase: "empty" });
});

it("writes the first-run answers at creation but leaves a setting the app locked alone", async () => {
  const { ports } = createBootstrapTestPorts("nancy");
  const update = vi.fn();
  const bootstrap = createBootstrap({
    ...ports,
    async start(material) {
      const peer = await ports.start(material);
      const locks = { requests: { value: "allowed", reason: "a kiosk" } } as const;
      update.mockImplementation(peer.settings.update);
      return { ...peer, settings: { ...peer.settings, get: async () => ({ ...await peer.settings.get(), locks }), update } };
    },
  });
  await bootstrap.open();
  expect(await bootstrap.createIdentity({
    name: "nancy", settings: { presenceAudience: "everyone", requests: "not_allowed" },
  })).toEqual({ ok: true });
  expect(update).toHaveBeenCalledExactlyOnceWith({ presence: "everyone" });
  const state = bootstrap.state();
  if (state.phase !== "ready") throw new Error("not ready");
  expect((await state.peer.snapshot()).presence.audience).toBe("everyone");
  await state.peer.close();
});

it("reports bad bio and avatar without touching storage or generating a key", async () => {
  const { ports } = createBootstrapTestPorts("nancy");
  const generate = vi.fn(ports.generate);
  const write = vi.fn(ports.store.createIfAbsent);
  const bootstrap = createBootstrap({ ...ports, generate, store: { ...ports.store, createIfAbsent: write } });
  await bootstrap.open();
  expect(await bootstrap.createIdentity({ name: "nancy", bio: "\u0000" })).toEqual({
    ok: false, reason: "invalid_profile", field: "bio", error: "bio_forbidden_character",
  });
  expect(await bootstrap.createIdentity({ name: "nancy", avatar: "not a picture" })).toEqual({
    ok: false, reason: "invalid_profile", field: "avatar", error: "avatar_invalid",
  });
  expect(await bootstrap.createIdentity({ name: "nancy", accent: 1.5 })).toEqual({
    ok: false, reason: "invalid_profile", field: "accent", error: "accent_invalid",
  });
  expect(generate).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(bootstrap.state()).toEqual({ phase: "empty" });
});

it("serializes commands locally, notifies subscribers, and refuses to recreate a ready peer", async () => {
  const { ports } = createBootstrapTestPorts("nancy");
  const generate = vi.fn(ports.generate);
  const bootstrap = createBootstrap({ ...ports, generate });
  const listener = vi.fn();
  const unsubscribe = bootstrap.subscribe(listener);
  await bootstrap.open();
  const creating = bootstrap.createIdentity({ name: "nancy" });
  const busy = { ok: false, reason: "busy" };
  expect(await bootstrap.open()).toEqual(busy);
  expect(await bootstrap.createIdentity({ name: "sluggo" })).toEqual(busy);
  expect(await bootstrap.connectExisting()).toEqual(busy);
  expect(await bootstrap.cancel()).toEqual(busy);
  unsubscribe();
  expect(await creating).toEqual({ ok: true });
  const state = bootstrap.state();
  if (state.phase !== "ready") throw new Error("expected a ready peer");
  try {
    const exists = { ok: false, reason: "identity_exists" };
    expect(await bootstrap.createIdentity({ name: "sluggo" })).toEqual(exists);
    expect(await bootstrap.connectExisting()).toEqual(exists);
    expect(generate).toHaveBeenCalledOnce();
    expect(listener.mock.calls.map(([value]) => value.phase)).toEqual(["checking", "empty", "creating"]);
  } finally {
    await state.peer.close();
  }
});

it("does not treat a read failure as empty and retries on open", async () => {
  const { ports } = createBootstrapTestPorts("nancy");
  const find = vi.fn(ports.store.find).mockRejectedValueOnce(new Error("storage unavailable"));
  const bootstrap = createBootstrap({ ...ports, store: { ...ports.store, find } });
  const error = { ok: false, reason: "failed", detail: "storage unavailable" };
  expect(await bootstrap.open()).toEqual(error);
  expect(bootstrap.state()).toEqual({ phase: "failed", error });
  expect(await bootstrap.open()).toEqual({ ok: true });
  expect(bootstrap.state()).toEqual({ phase: "empty" });
});

it("rechecks the store under the lock before generating, even after a prior empty open", async () => {
  const firstPorts = createBootstrapTestPorts("nancy").ports;
  const first = createBootstrap(firstPorts);
  const otherPorts = createBootstrapTestPorts("sluggo", { store: firstPorts.store }).ports;
  const generate = vi.fn(otherPorts.generate);
  const other = createBootstrap({ ...otherPorts, generate });
  await Promise.all([first.open(), other.open()]);
  await first.createIdentity({ name: "nancy" });
  const state = first.state();
  if (state.phase !== "ready") throw new Error("expected a ready peer");
  try {
    expect(await other.createIdentity({ name: "sluggo" })).toEqual({ ok: false, reason: "identity_exists" });
    expect(generate).not.toHaveBeenCalled();
  } finally {
    await state.peer.close();
  }
});

it("cancels while the link transport is being prepared and discards it when it arrives", async () => {
  const { ports } = createBootstrapTestPorts("nancy");
  let markPreparing!: () => void;
  let release!: () => void;
  const preparing = new Promise<void>(resolve => { markPreparing = resolve; });
  const prepared = new Promise<void>(resolve => { release = resolve; });
  const discarded = vi.fn();
  const bootstrap = createBootstrap({ ...ports, link: {
    ...ports.link,
    async prepare(signer) {
      const transport = await ports.link.prepare(signer);
      markPreparing();
      await prepared;
      return { ...transport, discard() { transport.discard(); discarded(); } };
    },
  } });
  expect(bootstrap.capabilities()).toEqual({ connectExisting: true, restore: false });
  await bootstrap.open();
  const connecting = bootstrap.connectExisting();
  await preparing;
  const cancelled = bootstrap.cancel();
  release();
  expect(await connecting).toEqual({ ok: false, reason: "busy" });
  expect(await cancelled).toEqual({ ok: true });
  expect(discarded).toHaveBeenCalledOnce();
  expect(bootstrap.state()).toEqual({ phase: "empty" });
  expect(await ports.store.find()).toBeUndefined();
});

it("releases the host when the offer expires and reports a typed failure", async () => {
  const { ports } = createBootstrapTestPorts("nancy");
  const bootstrap = createBootstrap(ports);
  await bootstrap.open();
  expect(await bootstrap.connectExisting()).toMatchObject({ ok: true });
  ports.clock.advance(600_000);
  await vi.waitFor(() => {
    expect(bootstrap.state()).toMatchObject({ phase: "failed", error: { reason: "failed", detail: expect.stringContaining("expired") } });
  });
  expect(await ports.store.find()).toBeUndefined();
});

it("refuses a verified link if another writer claimed the store before installation", async () => {
  const existing = createBootstrapTestPorts("nancy");
  const old = createBootstrap(existing.ports);
  await old.open();
  await old.createIdentity({ name: "nancy" });
  const state = old.state();
  if (state.phase !== "ready") throw new Error("expected a ready peer");
  const { peer } = state;
  const { ports } = createBootstrapTestPorts("nancy.phone", { network: existing.network, clock: existing.ports.clock });
  const bootstrap = createBootstrap(ports);
  try {
    await bootstrap.open();
    const offer = await bootstrap.connectExisting();
    if (!offer.ok) throw new Error(`could not offer link: ${offer.reason}`);
    const winner = await existing.ports.store.find();
    if (!winner) throw new Error("expected a stored identity");
    expect(await ports.store.createIfAbsent(winner)).toEqual({ ok: true });
    const accepting = await peer.devices.linkNewDevice(offer.value);
    if (!accepting.ok) throw new Error(`could not accept link: ${accepting.reason}`);
    await vi.waitFor(() => {
      expect(bootstrap.state()).toMatchObject({ phase: "linking", offer: { phase: "comparing_code" } });
      expect(accepting.value.state().phase).toBe("comparing_code");
    });
    expect(await bootstrap.confirmLink(true)).toEqual({ ok: true });
    accepting.value.confirm(true);
    await vi.waitFor(() => {
      expect(bootstrap.state()).toEqual({ phase: "failed", error: { ok: false, reason: "identity_exists" } });
      expect(accepting.value.state().phase).toBe("failed");
    });
    expect(await ports.store.find()).toEqual(winner);
  } finally {
    await bootstrap.cancel();
    await peer.close();
  }
});
