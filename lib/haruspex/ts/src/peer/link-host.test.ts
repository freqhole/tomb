import { describe, expect, it, vi } from "vitest";
import { importLinkBundle } from "../devices/link/bundle.js";
import { encodeLink, linkHello } from "../devices/link/wire.js";
import { createMemoryDeviceOpStore } from "../devices/memory.js";
import { cast, castAddressSigner, castSigner, createSeqIds } from "../testing/peer/cast.js";
import { createManualClock } from "../testing/peer/clock.js";
import { buildDeviceWorld } from "../testing/peer/device-world.js";
import { createLoopbackNetwork } from "../testing/peer/loopback.js";
import { createProbe } from "../testing/peer/probe.js";
import { expectScenarioPasses, parseDeviceScenario, parseScenario, runScenario } from "../testing/peer/scenario.js";
import { buildWorld } from "../testing/peer/world.js";
import type { Stream, Transport } from "../transport/ports.js";
import { createPeerCoreStore } from "./core/ids.js";
import { createLinkHost, createPeerFromLink, LinkHostError, type LinkHostOptions, type Peer } from "./peer.js";

describe("first-run device link scenarios", () => {
  it("link-new-device-first-run", async () => {
    const scenario = parseDeviceScenario({
      name: "link-new-device-first-run",
      cast: ["nancy", "sluggo"],
      steps: [
        { peer: "sluggo", do: "addFriend", args: { to: "nancy" } },
        { settle: true },
        { peer: "nancy", do: "acceptRequest", args: { from: "sluggo" } },
        { settle: true },
      ],
    });
    const world = await buildDeviceWorld(scenario);
    const signer = castAddressSigner("nancy.phone");
    const ops = createMemoryDeviceOpStore();
    const base = world.network.transportFor(signer.key);
    let listeners = 0;
    let peakListeners = 0;
    const transport: Transport = {
      ...base,
      onStream(handler) {
        peakListeners = Math.max(peakListeners, ++listeners);
        const unsubscribe = base.onStream(handler);
        return () => { unsubscribe(); listeners--; };
      },
    };
    let store: ReturnType<typeof createPeerCoreStore> | undefined;
    const importBundle = vi.fn<LinkHostOptions["importBundle"]>(async (bundle, identity) => {
      expect(await ops.list(identity)).toHaveLength(2);
      store = createPeerCoreStore(identity);
      expect(await importLinkBundle(store, bundle, identity)).toMatchObject({ imported: 1 });
    });
    const host = createLinkHost({ transport, signer, ops, clock: world.clock, importBundle });
    let phone: Peer | undefined;
    try {
      expectScenarioPasses(await runScenario(scenario, world.env));
      expect(await ops.identities()).toEqual([]);
      expect(host.result()).toBeUndefined();
      expect(listeners).toBe(1);
      const opened = host.openOffer();
      const building = createPeerFromLink(host, ({ identity }) => {
        expect(identity).toBe(cast.nancy.key);
        if (!store) throw new Error("link completed without importing the bundle");
        return { store, card: cast.nancy.card, ids: createSeqIds("nancy.phone") };
      });
      const approve = vi.fn(async () => true);
      const started = await world.peers.nancy.devices.linkNewDevice(opened.text, { approve });
      if (!started.ok) throw new Error(`could not start link: ${started.reason}`);
      const existing = started.value;
      await world.network.settle();
      await existing.idle();
      expect(opened.link.words()).toHaveLength(4);
      expect(opened.link.words()).toEqual(existing.words());
      opened.link.confirm(true);
      existing.confirm(true);
      phone = await building;
      await phone.idle();
      expect(phone.key).toBe(cast.nancy.key);
      expect(listeners).toBe(1);
      expect(peakListeners).toBe(1);
      expect(host.result()).toEqual({ identity: phone.key, ops, bundle: importBundle.mock.calls[0]?.[0] });
      await existing.idle();
      expect(existing.state().phase).toBe("done");
      expect(approve).toHaveBeenCalledExactlyOnceWith({
        identity: phone.key, newKey: signer.key, words: existing.words(),
      });
      const probe = createProbe(world.network.transportFor(cast.sluggo.key));
      expect(await probe.send(signer.key, "hello", 1)).toEqual({ ok: true });
      expect(probe.read()).toMatchObject({ replies: 1 });
      await world.network.settle();
      const friend = await world.adapters.sluggo.view();
      expect(friend.deviceSets?.nancy?.active).toEqual(expect.arrayContaining(["nancy", signer.key]));
      expect(friend.deviceSets?.nancy?.active).toHaveLength(2);
    } finally {
      host.stop();
      await Promise.all([phone?.close(), ...Object.values(world.peers).map((peer) => peer.close())]);
    }
    expect(listeners).toBe(0);
  });

  it("link-host-ignores-non-link-streams", async () => {
    const scenario = parseScenario({
      name: "link-host-ignores-non-link-streams",
      cast: ["sluggo"],
      steps: ["hello", "pull", "relay-put"].flatMap((message) => [
        { peer: "sluggo", do: "probe", args: { to: "nancy", message } },
        { peer: "sluggo", expect: { probe: { replies: 0, closed: 1 } } },
      ]),
    });
    const { clock, network, peers, env } = buildWorld(scenario.cast);
    const signer = castSigner("nancy");
    const transport = network.transportFor(signer.key);
    const host = createLinkHost({ transport, signer, clock, ops: createMemoryDeviceOpStore(), importBundle: vi.fn() });
    const codes: string[] = [];
    host.trace((event) => { if (event.kind === "dropped") codes.push(event.code); });
    const probe = createProbe(network.transportFor(cast.sluggo.key));
    try {
      expect(await probe.send(signer.key, "device-link", 1)).toEqual({ ok: true });
      expect(probe.read()).toMatchObject({ replies: 0, closed: 1 });
      const { link } = host.openOffer();
      expect(() => host.openOffer()).toThrow(expect.objectContaining({ reason: "busy" }));
      expectScenarioPasses(await runScenario(scenario, env));
      expect(codes).toEqual(["link_host_no_open_offer", ...Array<string>(3).fill("link_host_not_link_hello")]);
      expect(link.open()).toBe(true);
      const from = cast.sluggo.key;
      const dialed = await network.transportFor(from).dial(signer.key);
      if (!dialed.ok) throw new Error("device link probe could not dial");
      await dialed.stream.send(encodeLink(linkHello(from, "hello")));
      expect((await dialed.stream.frames()[Symbol.asyncIterator]().next()).done).toBe(false);
      expect(await probe.send(signer.key, "device-link", 1)).toEqual({ ok: true });
      expect(probe.read()).toMatchObject({ replies: 0, closed: 1 });
      expect(codes.at(-1)).toBe("link_host_no_open_offer");
      const completion = host.waitForResult();
      host.stop();
      await expect(completion).resolves.toBeUndefined();
      expect(link.state().phase).toBe("failed");
      expect(() => host.openOffer()).toThrow(expect.objectContaining({ reason: "stopped" }));
    } finally {
      host.stop();
      await peers.sluggo.close();
    }
    await network.settle();
  });
});

it("budgets streams by the authenticated key before reading frames", async () => {
  const clock = createManualClock();
  const signer = castSigner("nancy");
  const frames = vi.fn(async function* () { yield new Uint8Array([0]); });
  const stream: Stream = { frames, close: vi.fn(), send: vi.fn() };
  const onStream = vi.fn<Transport["onStream"]>(() => () => undefined);
  const host = createLinkHost({
    transport: { self: signer.key, onStream, dial: vi.fn() }, clock, signer,
    ops: createMemoryDeviceOpStore(), importBundle: vi.fn(),
  });
  const codes: string[] = [];
  host.trace((event) => { if (event.kind === "dropped") codes.push(event.code); });
  const handle = onStream.mock.calls[0]![0];
  for (let index = 0; index < 21; index++) await handle(cast.sluggo.key, stream);
  expect(frames).toHaveBeenCalledTimes(20);
  expect(codes.at(-1)).toBe("link_host_over_budget");
  await handle(cast.fritzi.key, stream);
  expect(frames).toHaveBeenCalledTimes(21);
  expect(stream.send).not.toHaveBeenCalled();
  host.stop();
});

it("rejects peer assembly with a typed error if the offer expires and permits a new offer", async () => {
  const clock = createManualClock();
  const signer = castSigner("nancy");
  const host = createLinkHost({
    transport: createLoopbackNetwork({ clock }).transportFor(signer.key),
    clock, signer, ops: createMemoryDeviceOpStore(), importBundle: vi.fn(),
  });
  const options = vi.fn(() => { throw new Error("should not assemble a peer"); });
  try {
    await expect(createPeerFromLink(host, options)).rejects.toBeInstanceOf(LinkHostError);
    host.openOffer({ ttlMs: 1_000 });
    const building = createPeerFromLink(host, options);
    clock.advance(1_000);
    await expect(building).rejects.toMatchObject({ reason: "not_completed" });
    expect(options).not.toHaveBeenCalled();
    expect(host.result()).toBeUndefined();
    expect(host.openOffer().link.open()).toBe(true);
  } finally {
    host.stop();
  }
});
