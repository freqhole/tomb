import { expect, it, vi } from "vitest";
import { createMemoryDeviceOpStore } from "../devices/memory.js";
import { createAddKey, createGenesis } from "../devices/statement.js";
import { DEFAULT_DEVICE_LIMITS } from "../devices/store.js";
import { buildDeviceWorld } from "../testing/peer/device-world.js";
import { cast, castAddressSigner, castSigner } from "../testing/peer/cast.js";
import type { DeclaredScenario } from "../testing/peer/declared.js";
import { expectScenarioPasses, runScenario, settleScenario } from "../testing/peer/scenario.js";
import type { CastAddress } from "../testing/peer/types.js";
import { buildAddressWorld, buildWorld } from "../testing/peer/world.js";

const nancy = cast.nancy.key;
const phone = castAddressSigner("nancy.phone").key;
const tablet = castAddressSigner("nancy.tablet").key;
const phoneSetup = { identity: "nancy", device: "phone" } as const;
const tabletSetup = { identity: "nancy", device: "tablet" } as const;
const twoDevices = { cast: ["nancy", "nancy.phone"], peers: { "nancy.phone": phoneSetup } } as const;
const threeDevices = {
  cast: ["nancy", "nancy.phone", "nancy.tablet"],
  peers: { "nancy.phone": phoneSetup, "nancy.tablet": tabletSetup },
} as const;

const scenarios: readonly DeclaredScenario<CastAddress>[] = [
  {
    name: "remove-device-from-another-device",
    ...threeDevices,
    peers: { ...threeDevices.peers, "nancy.phone": { ...phoneSetup, linked: false } },
    steps: [
      { settle: true },
      { peer: "nancy", do: "linkDevice", args: { device: "nancy.phone" } },
      { settle: true },
      { peer: "nancy.tablet", expect: { devices: {
        entries: [{ key: tablet, isCurrent: true, status: "active", addedBy: nancy, lastActive: 1_700_000_000_000, app: null, platform: "other" }],
        notices: [{ kind: "added", key: phone, origin: nancy, canUndo: false }],
      }, deviceViews: { list: { devices: [{ id: tablet, lastActive: { dateTime: "2023-11-14T22:13:20.000Z" } }] } } } },
      { peer: "nancy", do: "removeDevice", args: { device: "nancy.phone" } },
      { settle: true },
      { peer: "nancy.tablet", expect: {
        devices: { frozen: false, entries: [{ key: phone, isCurrent: false, status: "removed", removedBy: nancy }],
          notices: [{ kind: "removed", key: phone, origin: nancy, canUndo: false }] },
        deviceViews: { list: { currentId: tablet, removedDevices: [{ id: phone }] }, frozen: null },
      } },
      { peer: "nancy.tablet", do: "restoreDevice", args: { device: "nancy.phone", refused: "not_active" } },
    ],
  },
  {
    name: "remove-own-device-refused-when-last",
    cast: ["nancy"],
    steps: [
      { peer: "nancy", do: "removeDevice", args: { device: "nancy", refused: "would_leave_no_devices" } },
      { peer: "nancy", expect: {
        devices: { frozen: false, entries: [{ key: nancy, isCurrent: true, status: "active" }] },
        deviceSets: { nancy: { storedOps: 1 } },
      } },
    ],
  },
  {
    name: "frozen-identity-shows-notice",
    ...twoDevices,
    steps: [
      { peer: "nancy", do: "removeDevice", args: { device: "nancy.phone" } },
      { peer: "nancy.phone", do: "removeDevice", args: { device: "nancy", stale: true } },
      { peer: "nancy", do: "learnDeviceHistory", args: { from: "nancy.phone" } },
      { peer: "nancy", expect: {
        devices: { frozen: true, rulesTooNew: false, entries: [{ key: nancy, status: "suspended", reason: "dispute" }],
          notices: [{ kind: "suspended", key: nancy, origin: phone, canUndo: false }] },
        deviceViews: { list: { devices: [{ id: nancy, conflict: true }] },
          frozen: { removals: [{ who: phone, target: nancy }] }, rulesTooNew: false },
      } },
      { peer: "nancy", do: "restoreDevice", args: { device: "nancy", refused: "not_active" } },
    ],
  },
  {
    name: "rules-too-new-notice",
    ...twoDevices,
    steps: [
      { settle: true },
      { peer: "nancy", do: "recordNewerRules", args: { device: "nancy.phone" } },
      { peer: "nancy", expect: {
        devices: { frozen: true, rulesTooNew: true, entries: { $length: 0 } },
        deviceViews: { rulesTooNew: true, frozen: null },
        deviceSetsRulesTooNew: ["nancy"], storedAuthority: ["nancy"],
      } },
      { peer: "nancy", do: "removeDevice", args: { device: "nancy.phone", refused: "not_active" } },
    ],
  },
  {
    name: "an-active-sibling-can-undo-a-disputed-removal",
    ...threeDevices,
    steps: [
      { peer: "nancy", do: "removeDevice", args: { device: "nancy.phone" } },
      { peer: "nancy.phone", do: "removeDevice", args: { device: "nancy", stale: true } },
      { peer: "nancy.tablet", do: "learnDeviceHistory", args: { from: "nancy" } },
      { peer: "nancy.tablet", do: "learnDeviceHistory", args: { from: "nancy.phone" } },
      { peer: "nancy.tablet", expect: { devices: {
        frozen: false, notices: [{ kind: "suspended", key: nancy, origin: phone, canUndo: true }],
      } } },
      { peer: "nancy.tablet", do: "restoreDevice", args: { device: "nancy" } },
      { peer: "nancy.tablet", expect: { devices: {
        entries: [{ key: nancy, status: "active" }], disputedRemovals: [{ key: phone }],
      } } },
      { peer: "nancy.tablet", do: "restoreDevice", args: { device: "nancy", refused: "not_active" } },
    ],
  },
];

it.each(scenarios)("$name", async (scenario) => {
  const world = await buildDeviceWorld(scenario);
  try {
    expectScenarioPasses(await runScenario(scenario, world.env));
  } finally {
    await Promise.all(Object.values(world.peers).map((peer) => peer.close()));
  }
});

it("returns typed link start failures without throwing", async () => {
  const { peers, clock } = await buildDeviceWorld({
    ...twoDevices, peers: { "nancy.phone": { ...phoneSetup, linked: false } }, name: "link results", steps: [],
  });
  const existing = peers.nancy.devices;
  const joining = peers["nancy.phone"].devices;
  try {
    await expect(existing.linkNewDevice("not an offer")).resolves.toMatchObject({ ok: false, reason: "bad_offer" });
    await expect(joining.openLinkOffer({ random: () => { throw new Error("random source unavailable"); } }))
      .resolves.toEqual({ ok: false, reason: "failed", detail: "random source unavailable" });
    const opened = await joining.openLinkOffer({ ttlMs: 1_000 });
    if (!opened.ok) throw new Error(`could not open link offer: ${opened.reason}`);
    await expect(joining.openLinkOffer()).resolves.toMatchObject({ ok: false, reason: "busy" });
    await expect(joining.linkNewDevice(opened.value.text)).resolves.toMatchObject({ ok: false, reason: "busy" });
    clock.advance(1_000);
    await expect(existing.linkNewDevice(opened.value.text)).resolves.toMatchObject({ ok: false, reason: "expired" });
  } finally {
    await Promise.all(Object.values(peers).map((peer) => peer.close()));
  }
});

it("refuses unconfigured device commands through the facade", async () => {
  const { peers: { nancy: peer } } = buildWorld(["nancy"]);
  try {
    for (const result of await Promise.all([peer.devices.openLinkOffer(), peer.devices.linkNewDevice("")])) {
      expect(result).toEqual({ ok: false, reason: "not_implemented", capability: "deviceLink" });
    }
    for (const result of await Promise.all([
      peer.devices.removeDevice(nancy), peer.devices.restoreDevice(nancy), peer.devices.renameDevice(nancy, "home"),
    ])) {
      expect(result).toEqual({ ok: false, reason: "not_implemented", capability: "deviceOps" });
    }
  } finally {
    await peer.close();
  }
});

it("signs a rename that siblings learn, skips the current label and refuses bad labels and inactive targets", async () => {
  const world = await buildDeviceWorld({ ...threeDevices, name: "rename", steps: [] });
  const { nancy: owner, "nancy.phone": sibling } = world.peers;
  const storedOps = async () => (await world.adapters.nancy?.view())?.deviceSets?.nancy?.storedOps;
  const label = async (peer: typeof owner, key: string) =>
    (await peer.snapshot()).devices.entries.find((entry) => entry.key === key)?.label;
  try {
    for (const bad of ["", "x".repeat(65)]) {
      await expect(owner.devices.renameDevice(phone, bad)).resolves.toMatchObject({ ok: false, reason: "refused" });
    }
    expect(await storedOps()).toBe(3);
    await expect(owner.devices.renameDevice(phone, " studio ")).resolves.toEqual({ ok: true });
    await expect(owner.devices.renameDevice(phone, " studio ")).resolves.toEqual({ ok: true });
    expect(await storedOps()).toBe(4);
    expect(await label(owner, phone)).toBe(" studio ");
    await settleScenario(world.env);
    await vi.waitFor(async () => expect(await label(sibling, phone)).toBe(" studio "));
    await expect(sibling.devices.renameDevice(nancy, "home")).resolves.toEqual({ ok: true });
    await settleScenario(world.env);
    await vi.waitFor(async () => expect(await label(owner, nancy)).toBe("home"));
    await expect(owner.devices.removeDevice(tablet)).resolves.toEqual({ ok: true });
    await expect(owner.devices.renameDevice(tablet, "desk")).resolves.toMatchObject({ ok: false, reason: "not_active" });
  } finally {
    await Promise.all(Object.values(world.peers).map((peer) => peer.close()));
  }
});

it("admits self-removal only through the configured quota and notifies the facade after commit", async () => {
  const ops = createMemoryDeviceOpStore();
  const signer = castSigner("nancy");
  const genesis = await createGenesis(signer);
  const sibling = await createAddKey(nancy, signer, castAddressSigner("nancy.phone"), [genesis.id], genesis.statement.at, "phone");
  await ops.put(nancy, [genesis, sibling]);
  const limited = { ...DEFAULT_DEVICE_LIMITS, opsPerSigner: 2 };
  const makePeer = (limits?: typeof limited) => buildAddressWorld(["nancy"], undefined, undefined,
    () => ({ devices: { identity: nancy, ops, limits } })).peers.nancy;

  const restricted = makePeer(limited);
  try {
    await expect(restricted.devices.removeDevice(nancy)).resolves.toMatchObject({ ok: false, reason: "refused" });
    expect(await ops.list(nancy)).toHaveLength(2);
    expect((await restricted.snapshot()).findings).toContainEqual(expect.objectContaining({ code: "device_ops_over_quota" }));
  } finally {
    await restricted.close();
  }

  const peer = makePeer();
  try {
    const changed = vi.fn();
    peer.subscribe(changed);
    await expect(peer.devices.removeDevice("invalid")).resolves.toMatchObject({ ok: false });
    await expect(peer.devices.removeDevice(` ${nancy.split(":")[1].toUpperCase()} `)).resolves.toEqual({ ok: true });
    await vi.waitFor(() => expect(changed).toHaveBeenCalled());
    const state = (await peer.snapshot()).devices;
    expect(state.entries).toMatchObject([
      { key: nancy, isCurrent: true, status: "removed" },
      { key: phone, label: "phone", isCurrent: false, addedBy: nancy, status: "active" },
    ]);
    expect(state.notices.some(({ kind }) => kind === "removed")).toBe(false);
  } finally {
    await peer.close();
  }
});
