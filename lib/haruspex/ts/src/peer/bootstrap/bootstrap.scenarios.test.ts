import { readdirSync, readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { createGenesis } from "../../devices/statement.js";
import { REACHABILITY } from "../../social/profile/reachability.js";
import { createBootstrapTestPorts, createMemoryBootstrapStore } from "../../testing/bootstrap/ports.js";
import { castAddressSigner, castSigner } from "../../testing/peer/cast.js";
import type { CastAddress } from "../../testing/peer/types.js";
import type { Peer } from "../api.js";
import { createBootstrap, type BootstrapMaterial, type BootstrapResult } from "./bootstrap.js";

const createInput = z.strictObject({
  name: z.string(), bio: z.string().optional(), avatar: z.string().optional(), accent: z.int().optional(),
  settings: z.strictObject({
    reachability: z.enum(REACHABILITY).optional(),
    presenceAudience: z.enum(["everyone", "friends", "nobody"]).optional(),
    requests: z.enum(["allowed", "not_allowed"]).optional(),
  }).optional(),
});
const result = z.enum(["ok", "failed", "busy", "identity_exists", "invalid_profile", "link_unavailable"]);
const fixture = z.strictObject({
  name: z.string(),
  setup: z.strictObject({
    stored: z.boolean().optional(),
    externalWriteOnGenerate: z.boolean().optional(),
    startFailures: z.number().int().min(0).optional(),
  }).optional(),
  steps: z.array(z.union([
    z.strictObject({ do: z.enum(["open", "cancel"]), result }),
    z.strictObject({ do: z.literal("connect"), result, draft: createInput.omit({ settings: true }).partial().optional() }),
    z.strictObject({ do: z.literal("completeLink"), result, existingName: z.string().optional() }),
    z.strictObject({ do: z.literal("create"), input: createInput, result, field: z.enum(["name", "bio", "avatar"]).optional() }),
    z.strictObject({ do: z.literal("raceCreates"), results: z.array(result) }),
    z.strictObject({ expect: z.record(z.string(), z.unknown()) }),
  ])),
});
const dir = new URL("../../../../rust/fixtures/bootstrap/", import.meta.url);
const reason = (outcome: BootstrapResult | BootstrapResult<string>) => outcome.ok ? "ok" : outcome.reason;

for (const file of readdirSync(dir).filter((file) => file.endsWith(".json")).sort()) {
  const { name, setup, steps } = fixture.parse(JSON.parse(readFileSync(new URL(file, dir), "utf8")));
  it(name, async () => {
    expect(file).toBe(`${name}.json`);
    const signer = castSigner("nancy");
    const existing: BootstrapMaterial<CastAddress> = {
      kind: "created", key: "nancy", identity: signer.key, ops: [await createGenesis(signer)], profile: { name: "nancy" },
    };
    const store = createMemoryBootstrapStore(setup?.stored ? existing : undefined);
    const observedStore = { find: vi.fn(store.find), createIfAbsent: vi.fn(store.createIfAbsent) };
    const { ports, network } = createBootstrapTestPorts("nancy.phone", { store: observedStore });
    let startFailures = setup?.startFailures ?? 0;
    let temporaryDevice: Awaited<ReturnType<typeof ports.link.prepare>> | undefined;
    let raceGate: (() => Promise<void>) | undefined;
    const generate = vi.fn(async (generateFor = ports.generate) => {
      if (setup?.externalWriteOnGenerate) expect(await store.createIfAbsent(existing)).toEqual({ ok: true });
      await raceGate?.();
      return generateFor();
    });
    const start = vi.fn(async (material: BootstrapMaterial<CastAddress>, startPeer = ports.start) => {
      if (startFailures-- > 0) throw new Error("injected start failure");
      return startPeer(material);
    });
    const prepare = vi.fn<typeof ports.link.prepare>(async (signer) => {
      const transport = temporaryDevice = await ports.link.prepare(signer);
      return { ...transport, discard: () => {
        temporaryDevice = undefined;
        transport.discard();
      } };
    });
    const bootstrap = createBootstrap({ ...ports, generate, start, link: { ...ports.link, prepare } });
    const peers = new Set<Peer>();
    bootstrap.subscribe(state => { if (state.phase === "ready") peers.add(state.peer); });
    let offerText: string | undefined;

    try {
      for (const step of steps) {
        if ("expect" in step) {
          const state = bootstrap.state();
          const material = await store.find();
          const peer = state.phase === "ready" ? state.peer : undefined;
          const profile = await peer?.profile.get();
          const snapshot = await peer?.snapshot();
          expect({
            phase: state.phase,
            finds: observedStore.find.mock.calls.length,
            generates: generate.mock.calls.length,
            writes: observedStore.createIfAbsent.mock.calls.length,
            starts: start.mock.calls.length,
            stored: material !== undefined,
            unchanged: JSON.stringify(material) === JSON.stringify(existing),
            offer: state.phase === "linking" && state.offer?.text === offerText && !!offerText,
            temporaryDevice: temporaryDevice !== undefined,
            sameIdentity: peer !== undefined && peer.key === material?.identity,
            name: profile?.name, bio: profile?.bio, accent: profile?.accent, reachability: snapshot?.reachability,
            presenceAudience: snapshot?.presence.audience, requests: snapshot?.settings.requests,
            ops: material?.ops.map(op => op.statement.kind),
          }).toMatchObject(step.expect);
          continue;
        }
        switch (step.do) {
          case "open":
            expect(reason(await bootstrap.open())).toBe(step.result);
            break;
          case "create": {
            const outcome = await bootstrap.createIdentity(step.input);
            expect(reason(outcome)).toBe(step.result);
            if (step.field) expect(outcome).toMatchObject({ field: step.field });
            break;
          }
          case "raceCreates": {
            const otherPorts = createBootstrapTestPorts("sluggo", { store: observedStore }).ports;
            let release!: () => void;
            const barrier = new Promise<void>(resolve => { release = resolve; });
            let arrivals = 0;
            // both tabs have passed their reads before either key is returned.
            raceGate = async () => { if (++arrivals === 2) release(); await barrier; };
            const other = createBootstrap({
              ...otherPorts, start: material => start(material, otherPorts.start),
              generate: () => generate(otherPorts.generate),
            });
            other.subscribe(state => { if (state.phase === "ready") peers.add(state.peer); });
            expect(await other.open()).toEqual({ ok: true });
            const outcomes = await Promise.all([
              bootstrap.createIdentity({ name: "nancy" }), other.createIdentity({ name: "sluggo" }),
            ]);
            expect(outcomes.map(reason).sort()).toEqual([...step.results].sort());
            break;
          }
          case "connect": {
            const outcome = await bootstrap.connectExisting(step.draft);
            expect(reason(outcome)).toBe(step.result);
            if (outcome.ok) offerText = outcome.value;
            break;
          }
          case "cancel":
            expect(reason(await bootstrap.cancel())).toBe(step.result);
            if (offerText) {
              const temporaryKey = castAddressSigner("nancy.phone").key;
              network.setOnline(temporaryKey, true);
              const dial = await network.transportFor(signer.key).dial(temporaryKey);
              if (dial.ok) dial.stream.close();
              expect(dial.ok).toBe(false);
            }
            break;
          case "completeLink": {
            const existingPorts = createBootstrapTestPorts("nancy", { network, clock: ports.clock }).ports;
            const oldPeer = await existingPorts.start(existing);
            peers.add(oldPeer);
            if (step.existingName !== undefined)
              expect(await oldPeer.profile.update({ name: step.existingName })).toEqual({ ok: true });
            const state = bootstrap.state();
            if (state.phase !== "linking" || !state.offer || !offerText) throw new Error("missing link offer");
            const accepted = await oldPeer.devices.linkNewDevice(offerText);
            if (!accepted.ok) throw new Error(`could not link: ${accepted.reason}`);
            await vi.waitFor(() => {
              const linking = bootstrap.state();
              const words = linking.phase === "linking" ? linking.offer?.words : undefined;
              expect(words).toHaveLength(4);
              expect(words).toEqual(accepted.value.words());
            });
            expect(await bootstrap.confirmLink(true)).toEqual({ ok: true });
            accepted.value.confirm(true);
            await vi.waitFor(() => expect(bootstrap.state().phase).toBe(step.result === "ok" ? "ready" : "failed"));
            await accepted.value.idle();
            expect(accepted.value.state().phase).toBe("done");
            break;
          }
        }
      }
    } finally {
      await bootstrap.cancel();
      await Promise.all([...peers].map(peer => peer.close()));
    }
  });
}
