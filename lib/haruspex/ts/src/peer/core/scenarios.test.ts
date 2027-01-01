import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, inject, it, vi } from "vitest";

import { buildSealedChatWorld } from "../../testing/peer/chat/sealed.js";
import { expectDeclaredNotices, previousPeers } from "../../testing/peer/declared.js";
import { buildDeviceWorld } from "../../testing/peer/device-world.js";
import { hasResourceSetup } from "../../testing/peer/resource-host.js";
import { expandScenario, expectScenarioPasses, parseDeviceScenario, parseScenario, runScenario, settleScenario, variationsToRun, varyScenario } from "../../testing/peer/scenario.js";
import { buildAddressWorld, buildWorld } from "../../testing/peer/world.js";
import { makeStore, setupKnockStoreTestEnvironment } from "../../testing/knock/idb.test-helpers.js";
import { cast } from "../../testing/peer/cast.js";
import type { DeclaredScenario } from "../../testing/peer/declared.js";
import type { CastAddress, CastName, Scenario } from "../../testing/peer/types.js";

const scenarioDir = new URL("../../../../rust/fixtures/scenarios/", import.meta.url);
const files = (dir: string) => readdirSync(new URL(`${dir}/`, scenarioDir))
  .filter((name) => name.endsWith(".json")).sort().map((name) => `${dir}/${name}`);
const readJson = (file: string): unknown => JSON.parse(readFileSync(new URL(file, scenarioDir), "utf8"));
const readBlock = (name: string): unknown => {
  try {
    return readJson(`blocks/${name}.json`);
  } catch {
    throw new Error(`unknown block ${name}`);
  }
};
/** a fixture with its `use` blocks spelled out, then the variation named in a `file [variation]` case label. */
function load(label: string): unknown {
  const [file, variation] = label.split(" [");
  const raw = expandScenario(readJson(file), readBlock);
  return variation === undefined ? raw : varyScenario(raw, variation.slice(0, -1));
}
/** each file plus a case per variation it lists or `HARUSPEX_VARIATIONS` names; unsupported or ill-fitting ones are skipped with their reason. */
function cases(list: string[]): string[] {
  return list.flatMap((file) => {
    const raw = expandScenario(readJson(file), readBlock);
    return [file, ...variationsToRun(raw as Scenario, process.env.HARUSPEX_VARIATIONS).flatMap(({ name, unsupported }) => {
      const varied = unsupported ?? varyScenario(raw, name);
      if (typeof varied !== "string") return [`${file} [${name}]`];
      it.skip(`${file} [${name}]: ${varied}`);
      return [];
    })];
  });
}
const retry = "devices/unverified-duplicate-gets-no-reply.json";
const groupDevices = "groups/group-device-authority.json";
const backupDevices = ["backup/erase-device-retracts-backup.json", "backup/backup-app-copies.json"];
const needsDeviceWorld = ({ cast, peers }: DeclaredScenario<CastAddress>) =>
  cast.some(name => name.includes(".") || hasResourceSetup(peers?.[name]));

function normalizeRelayFixture(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null) return raw;
  const fixture = raw as { peers?: Record<string, Record<string, unknown>> };
  if (!fixture.peers) return raw;
  const peers = Object.fromEntries(Object.entries(fixture.peers).map(([name, setup]) => {
    const apps = typeof setup.apps === "object" && setup.apps !== null
      ? { ...(setup.apps as Record<string, unknown>) } : {};
    const hosted = setup.hostedRelayApps;
    if (Array.isArray(hosted)) {
      for (const app of hosted) {
        if (typeof app === "string") apps[app] = { name: app, relay: name };
      }
    }
    const legacyRelays = setup.relays;
    if (Array.isArray(legacyRelays)) {
      for (const relay of legacyRelays) {
        if (typeof relay === "string") {
          apps[`relay-${relay}`] = { name: `relay-${relay}`, relay };
        }
      }
    }
    const { hostedRelayApps: _hosted, relays: _relays, ...rest } = setup;
    const hasLegacyHosted = Array.isArray(hosted);
    return [name, { ...rest, ...(Object.keys(apps).length || hasLegacyHosted ? { apps } : {}) }];
  }));
  return { ...fixture, peers };
}

describe("shared access scenarios", () => {
  setupKnockStoreTestEnvironment();
  it("uses bare peer keys for knocks and app data", async () => {
    const world = buildAddressWorld(["nancy", "sluggo"], undefined, undefined,
      (name) => ({ knockStore: makeStore("access-bare", name) }));
    const { nancy, sluggo } = world.peers;
    const bare = ` ${sluggo.key.split(":")[1].toUpperCase()} `;
    try {
      expect(await nancy.addFriend(sluggo.key)).toMatchObject({ ok: true });
      await settleScenario(world.env);
      expect(await sluggo.respondToRequest((await sluggo.snapshot()).requests.incoming[0].id, "accept")).toMatchObject({ ok: true });
      await settleScenario(world.env);
      const received = vi.fn();
      expect(await sluggo.as("wall").subscribe(received)).toMatchObject({ ok: true });
      expect(await nancy.as("wall").send(bare, { paint: "red" })).toBe("delivered");
      await settleScenario(world.env);
      expect(received).toHaveBeenCalledWith(expect.objectContaining({ from: nancy.key, body: { paint: "red" } }));
      expect(await nancy.as("wall").send("invalid", {})).toBe("refused");
      expect(await nancy.access.knock(bare, { kind: "account" })).toMatchObject({ ok: true });
      await settleScenario(world.env);
      expect((await nancy.snapshot()).access?.knocksOut).toEqual(expect.arrayContaining([
        expect.objectContaining({ nodeId: sluggo.key }),
      ]));
      expect(await nancy.access.knock("invalid", { kind: "account" })).toMatchObject({ ok: false, reason: "refused" });
    } finally {
      await Promise.all(Object.values(world.peers).map((peer: any) => peer.close()));
    }
  });
  it.each(cases(files("access")))("%s", async (file) => {
    const scenario = parseDeviceScenario(normalizeRelayFixture(load(file)));
    const world = needsDeviceWorld(scenario) ? await buildDeviceWorld(scenario)
      : buildAddressWorld(scenario.cast, previousPeers(scenario), scenario.peers, (name) => {
        const extensions = new Map<string, unknown>([["hello_music", "fixture"]]);
        return {
          knockStore: makeStore("access", name),
          extensions: {
            get: () => undefined,
            read: async (namespace) => extensions.get(namespace),
            write: async (namespace, value) => { extensions.set(namespace, value); },
          },
        };
      });
    try {
      expectScenarioPasses(await runScenario(scenario, world.env));
    } finally {
      await Promise.all(Object.values(world.peers).map((peer: any) => peer.close()));
    }
  });
});

describe.skipIf(!inject("sealWasm"))("shared sealed chat scenarios through the real seal manager", () => {
  // the real seal manager is wasm-bound and the circle scenario takes about 2s alone, so the default
  // 5s timeout flakes when the full suite loads the machine.
  it.each(cases([...files("chat/sealed"), ...files("relay/sealed")]))("%s", { timeout: 20_000 }, async (file) => {
    const scenario = parseDeviceScenario(load(file));
    const world = await buildSealedChatWorld(scenario);
    try {
      expectScenarioPasses(await runScenario(scenario, world.env));
    } finally {
      await world.close();
    }
  });
});

describe("shared scenarios through the peer facade", () => {
  it("isolates backup scenario codes between worlds", async () => {
    const scenario = parseDeviceScenario(load("backup/backup-app-copies.json"));
    const first = await buildDeviceWorld(scenario);
    const second = await buildDeviceWorld(scenario);
    try {
      const end = scenario.steps.findIndex(step => "do" in step && step.do === "setBackupCopy");
      expectScenarioPasses(await runScenario({ ...scenario, steps: scenario.steps.slice(0, end + 1) }, first.env));
      expect(await second.env.peers.nancy.run("findBackupCopy", { codeFrom: "nancy" }))
        .toEqual({ ok: false, error: "no recovery code shown for that peer" });
    } finally {
      await Promise.all([...Object.values(first.peers), ...Object.values(second.peers)].map(peer => peer.close()));
    }
  });

  it("uses a bare hub key when enabling backup", async () => {
    const scenario = parseScenario(JSON.parse(readFileSync(new URL("backup/backup-opt-out.json", scenarioDir), "utf8")));
    const world: any = buildWorld(
      scenario.cast as readonly CastName[],
      previousPeers(scenario as DeclaredScenario<CastName>),
      scenario.peers as never,
    );
    const { nancy, rollo } = world.peers;
    try {
      expect(await nancy.addFriend(rollo.key)).toMatchObject({ ok: true });
      await settleScenario(world.env);
      expect(await rollo.respondToRequest((await rollo.snapshot()).requests.incoming[0].id, "accept")).toMatchObject({ ok: true });
      await settleScenario(world.env);
      expect(await nancy.backup.enable("invalid")).toMatchObject({ ok: false, detail: "invalid hub peer key" });
      const bare = ` ${rollo.key.split(":")[1].toUpperCase()} `;
      expect(await nancy.backup.enable(bare)).toMatchObject({ ok: true, value: { status: { hub: rollo.key } } });
      expect(await nancy.backup.enable("invalid")).toMatchObject({ ok: false, detail: "invalid hub peer key" });
    } finally {
      await Promise.all(Object.values(world.peers).map((peer: any) => peer.close()));
    }
  });
  it.each(cases([...files("."), ...files("relay"), ...files("groups").filter((name) => name !== groupDevices), ...files("limits"), ...files("peer-finish"), ...files("apps"), ...files("app-data"), ...files("outbox"), ...files("chat"), ...files("mutuals"), ...files("backup").filter((name) => !backupDevices.includes(name)), retry]))("%s", async (file) => {
    const raw = normalizeRelayFixture(load(file));
    const scenario = Array.isArray((raw as { cast?: unknown }).cast)
      && ((raw as { cast: unknown[] }).cast).some(address => typeof address === "string" && address.includes("."))
      ? parseDeviceScenario(raw)
      : parseScenario(raw);
    const world: any = needsDeviceWorld(scenario)
      ? await buildDeviceWorld(scenario)
      : buildWorld(scenario.cast as any, previousPeers(scenario as any), scenario.peers as any);
    try {
      for (const name of scenario.cast as readonly string[]) {
        const apps = ((scenario.peers as any)?.[name]?.apps ?? {}) as Record<string, any>;
        for (const [id, displayName] of Object.entries(apps)) {
          const relay = typeof displayName === "string" || displayName.relay === undefined
            ? undefined : { key: cast[displayName.relay as CastName].key };
          const result = await world.peers[name].apps.register({
            id, name: typeof displayName === "string" ? displayName : displayName.name,
            ...(relay === undefined ? {} : { relay }),
          });
          if (!result.ok) throw new Error(`could not seed ${name}'s app ${id}: ${result.detail}`);
        }
      }
      expectScenarioPasses(await runScenario(scenario as any, world.env));
      expectDeclaredNotices(scenario as any);
    } finally {
      await Promise.all(Object.values(world.peers).map((peer: any) => peer.close()));
    }
  });

  it.each(cases([...files("devices").filter((name) => name !== retry), groupDevices, ...backupDevices]))("%s", async (file) => {
    const scenario = parseDeviceScenario(load(file));
    const world = await buildDeviceWorld(scenario);
    try {
      expectScenarioPasses(await runScenario(scenario, world.env));
    } finally {
      await Promise.all(Object.values(world.peers).map((peer: any) => peer.close()));
    }
  });

  it("lets a linked device refresh and remove an app backup copy", async () => {
    const raw = structuredClone(readJson("backup/backup-app-copies.json")) as {
      steps: { peer?: string; do?: string; args?: Record<string, unknown>; expect?: Record<string, unknown> }[];
    };
    const enabled = raw.steps.findIndex(({ do: action, args }) => action === "setBackupCopy" && args?.on === true);
    const disabled = raw.steps.findIndex(({ do: action, args }) => action === "setBackupCopy" && args?.on === false);
    expect(enabled).toBeGreaterThanOrEqual(0);
    expect(disabled).toBeGreaterThan(enabled);
    raw.steps.splice(enabled + 3, 0,
      { peer: "nancy.phone", do: "refreshBackupCopies" },
      { peer: "nancy.phone", expect: { backup: { copies: [{ app: "garden", hub: "rollo", state: "saved" }] } } },
    );
    raw.steps.find(({ do: action, args }) => action === "setBackupCopy" && args?.on === false)!.peer = "nancy.phone";
    const scenario = parseDeviceScenario(raw);
    const world = await buildDeviceWorld(scenario);
    try {
      expectScenarioPasses(await runScenario(scenario, world.env));
    } finally {
      await Promise.all(Object.values(world.peers).map((peer: any) => peer.close()));
    }
  });
});
