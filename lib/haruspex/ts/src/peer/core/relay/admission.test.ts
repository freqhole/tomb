import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

import { ADMISSION_KIND } from "../../../relay/admission/seal.js";
import { RecordIdSchema } from "../../../social/core/primitives.js";
import { castKey } from "../../../testing/peer/cast.js";
import { buildDeviceWorld } from "../../../testing/peer/device-world.js";
import { expectScenarioPasses, parseScenario, runScenario, settleScenario } from "../../../testing/peer/scenario.js";
import { DEFAULT_RECORD_LIMITS } from "../../../record/extra.js";

// the twin of rust `offline_host_decides_a_request_its_relay_hub_held`: the fixture is the setup only,
// as there; the offline knock, the pull and the decision need hooks the shared runners lack.
const fixture = new URL("../../../../../rust/fixtures/relay/admission-copy-through-relay-hub.json", import.meta.url);

/** the fixture world, with nancy's sealing key delegated to rollo and the evidence at sluggo. */
async function readyWorld() {
  const scenario = parseScenario(JSON.parse(readFileSync(fixture, "utf8")));
  const world = await buildDeviceWorld(scenario);
  const nancy = castKey("nancy");
  expectScenarioPasses(await runScenario(scenario, world.env));
  const host = world.resourceHosts.get("nancy")!;
  await world.cores.nancy.refresh();
  const offer = host.offer("garden");
  expect(offer).toBeDefined();
  const tx = await world.stores.sluggo.begin();
  const id = RecordIdSchema.parse(nancy);
  const kept = await tx.loadOpaque("peer_core_friend_ext", id, DEFAULT_RECORD_LIMITS);
  const value = kept?.value !== null && typeof kept?.value === "object" ? kept.value : {};
  await tx.compareExchangeOpaque("peer_core_friend_ext", id, kept?.revision ?? null, {
    recordKind: "peer_core_friend_ext", id, revision: (kept?.revision ?? -1) + 1, updatedAt: world.clock.now(),
    deletedAt: null, version: 1,
    value: { ...value, "haruspex.hosted-apps": { v: 1, apps: [{ id: "garden", name: "garden", admission: offer! }] } },
  }, DEFAULT_RECORD_LIMITS);
  await tx.commit();
  const heldCopies = async () => (await world.held.rollo.forTarget(nancy, Number.MAX_SAFE_INTEGER))
    .filter(({ kind }) => kind === ADMISSION_KIND);
  const knocks = async (name: "nancy" | "sluggo", direction: "inbound" | "outbound") =>
    (await world.knockStores.get(name)!.listAll())
      .filter((row) => row.direction === direction && row.metadata?.app === "garden");
  const close = () => Promise.all(Object.values(world.peers).map((peer) => peer.close()));
  return { world, nancy, host, heldCopies, knocks, close };
}

it("the refresh tick hands off again after the relay hub was away", async () => {
  const { world, nancy, heldCopies, close } = await readyWorld();
  try {
    world.network.setOnline(nancy, false);
    world.network.setOnline(castKey("rollo"), false);
    await world.cores.sluggo.access.knockForApp("garden", nancy, { kind: "resource", resourceId: "garden" }, "let me in");
    expect(await heldCopies()).toHaveLength(0);
    world.network.setOnline(castKey("rollo"), true);
    await world.cores.sluggo.refresh();
    expect(await heldCopies()).toHaveLength(1);
    // a handed-off request is not sent again.
    await world.cores.sluggo.refresh();
    expect(await heldCopies()).toHaveLength(1);
  } finally {
    await close();
  }
});

it("a full request replaces the shortened text a relay hub held", async () => {
  const { world, nancy, host, heldCopies, knocks, close } = await readyWorld();
  try {
    world.network.setOnline(nancy, false);
    await world.cores.sluggo.access.knockForApp("garden", nancy, { kind: "resource", resourceId: "garden" }, "let me in");
    const [copy] = await heldCopies();
    expect(copy).toBeDefined();
    // real shortening needs a text past the sealed size limit; cut the opened copy by hand instead.
    const opened = await host.openHeld(copy!.payload, castKey("rollo"));
    expect(opened).toBeDefined();
    expect(await host.takeHeld({ ...opened!, shortened: true, text: { ...opened!.text, message: "let" } })).toBe(true);
    expect((await knocks("nancy", "inbound"))[0]?.message).toBe("let");

    // the applicant's direct request, resent when the host comes back, carries the full text.
    world.network.setOnline(nancy, true);
    await settleScenario(world.env);
    world.clock.advance(120_000);
    await settleScenario(world.env);
    const inbound = await knocks("nancy", "inbound");
    expect(inbound).toHaveLength(1);
    expect(inbound[0]?.message).toBe("let me in");
    expect(inbound[0]?.status).toBe("pending");
  } finally {
    await close();
  }
});

it("an offline host decides a request its relay hub held", async () => {
  const { world, nancy, host, knocks, close } = await readyWorld();
  const heldCopies = async () => (await world.held.rollo.forTarget(nancy, Number.MAX_SAFE_INTEGER))
    .filter(({ kind }) => kind === ADMISSION_KIND).length;
  try {
    world.network.setOnline(nancy, false);
    const result = await world.cores.sluggo.access.knockForApp("garden", nancy, { kind: "resource", resourceId: "garden" }, "let me in");
    expect(result.ok).toBe(false);
    expect(await heldCopies()).toBe(1);
    expect(await knocks("sluggo", "outbound")).toHaveLength(1);
    // the hub serves a held copy to nobody through the ordinary push.
    expect(await world.held.rollo.forTarget(nancy, Number.MAX_SAFE_INTEGER)).toHaveLength(1);

    // the host comes back, pulls the copy and holds one pending request.
    world.network.setOnline(nancy, true);
    await settleScenario(world.env);
    world.clock.advance(120_000);
    await settleScenario(world.env);
    await world.cores.nancy.refresh();
    await settleScenario(world.env);
    expect(await heldCopies()).toBe(0);
    const inbound = await knocks("nancy", "inbound");
    expect(inbound).toHaveLength(1);
    expect(inbound[0]?.status).toBe("pending");
    expect(inbound[0]?.nodeId).toBe(castKey("sluggo"));
    // a second pull finds nothing new.
    await world.cores.nancy.refresh();
    expect(await knocks("nancy", "inbound")).toHaveLength(1);

    // the host decides once, and the applicant learns that one outcome.
    expect(await host.answer("garden", { decision: "accept" })).toEqual({ ok: true });
    await settleScenario(world.env);
    const outbound = await knocks("sluggo", "outbound");
    expect(outbound).toHaveLength(1);
    expect(outbound[0]?.status).toBe("accepted");
    expect((await knocks("nancy", "inbound"))[0]?.status).toBe("accepted");
  } finally {
    await close();
  }
});
