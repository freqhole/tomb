import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, inject, it, vi } from "vitest";

import { buildSealedChatWorld } from "../../testing/peer/chat/sealed.js";
import { expectDeclaredNotices, previousPeers } from "../../testing/peer/declared.js";
import { buildDeviceWorld } from "../../testing/peer/device-world.js";
import { hasResourceSetup } from "../../testing/peer/resource-host.js";
import { expectScenarioPasses, parseDeviceScenario, parseScenario, runScenario, settleScenario } from "../../testing/peer/scenario.js";
import { buildAddressWorld, buildWorld } from "../../testing/peer/world.js";
import { makeStore, setupKnockStoreTestEnvironment } from "../../testing/knock/idb.test-helpers.js";
import { cast } from "../../testing/peer/cast.js";
import type { DeclaredScenario } from "../../testing/peer/declared.js";
import type { CastAddress, CastName } from "../../testing/peer/types.js";

const scenarioDir = new URL("../../../../rust/fixtures/scenarios/", import.meta.url);
const files = (dir: string) => readdirSync(new URL(`${dir}/`, scenarioDir))
  .filter((name) => name.endsWith(".json")).sort().map((name) => `${dir}/${name}`);
const retry = "devices/unverified-duplicate-gets-no-reply.json";
const groupDevices = "groups/group-device-authority.json";
const backupDevices = "backup/erase-device-retracts-backup.json";
const relayProfile = "relay/shared-app-learned-from-profile.json";
const rustOnlyRelayScenarios = new Set([
  "relay/backup-needs-a-role.json", "relay/refuses-non-member.json", "relay/hold-for-nobody.json",
]);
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
  it.each(files("access"))("%s", async (file) => {
    const scenario = parseDeviceScenario(normalizeRelayFixture(JSON.parse(readFileSync(new URL(file, scenarioDir), "utf8"))));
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
  it.each([...files("chat/sealed"), relayProfile])("%s", async (file) => {
    const scenario = parseDeviceScenario(JSON.parse(readFileSync(new URL(file, scenarioDir), "utf8")));
    const world = await buildSealedChatWorld(scenario);
    try {
      expectScenarioPasses(await runScenario(scenario, world.env));
    } finally {
      await world.close();
    }
  });
});

describe("shared scenarios through the peer facade", () => {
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
  it.each([...files("."), ...files("relay").filter(file => file !== relayProfile && !rustOnlyRelayScenarios.has(file)), ...files("groups").filter((name) => name !== groupDevices), ...files("limits"), ...files("peer-finish"), ...files("apps"), ...files("app-data"), ...files("outbox"), ...files("chat"), ...files("backup").filter((name) => name !== backupDevices), retry])("%s", async (file) => {
    const raw = normalizeRelayFixture(JSON.parse(readFileSync(new URL(file, scenarioDir), "utf8")));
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

  it.each([...files("devices").filter((name) => name !== retry), groupDevices, backupDevices])("%s", async (file) => {
    const scenario = parseDeviceScenario(JSON.parse(readFileSync(new URL(file, scenarioDir), "utf8")));
    const world = await buildDeviceWorld(scenario);
    try {
      expectScenarioPasses(await runScenario(scenario, world.env));
    } finally {
      await Promise.all(Object.values(world.peers).map((peer: any) => peer.close()));
    }
  });
});
