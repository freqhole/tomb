import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, inject, it, vi } from "vitest";

import { buildSealedChatWorld } from "../../testing/peer/chat/sealed.js";
import { expectDeclaredNotices, previousPeers } from "../../testing/peer/declared.js";
import { buildDeviceWorld } from "../../testing/peer/device-world.js";
import { expectScenarioPasses, parseDeviceScenario, parseScenario, runScenario, settleScenario } from "../../testing/peer/scenario.js";
import { buildAddressWorld, buildWorld } from "../../testing/peer/world.js";
import { makeStore, setupKnockStoreTestEnvironment } from "../../testing/knock/idb.test-helpers.js";

const scenarioDir = new URL("../../../../rust/fixtures/scenarios/", import.meta.url);
const files = (dir: string) => readdirSync(new URL(`${dir}/`, scenarioDir))
  .filter((name) => name.endsWith(".json")).sort().map((name) => `${dir}/${name}`);
const retry = "devices/unverified-duplicate-gets-no-reply.json";
const groupDevices = "groups/group-device-authority.json";
const backupDevices = "backup/erase-device-retracts-backup.json";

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
      await Promise.all(Object.values(world.peers).map(peer => peer.close()));
    }
  });
  it.each(files("access").filter((file) => file !== "access/resource-admission.json"))("%s", async (file) => {
    const scenario = parseDeviceScenario(JSON.parse(readFileSync(new URL(file, scenarioDir), "utf8")));
    const world = scenario.cast.some((name) => name.includes(".")) ? await buildDeviceWorld(scenario)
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
      await Promise.all(Object.values(world.peers).map((peer) => peer.close()));
    }
  });
});

describe.skipIf(!inject("sealWasm"))("shared sealed chat scenarios through the real seal manager", () => {
  it.each(files("chat/sealed"))("%s", async (file) => {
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
    const world = buildWorld(scenario.cast, previousPeers(scenario), scenario.peers);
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
      await Promise.all(Object.values(world.peers).map(peer => peer.close()));
    }
  });
  it.each([...files("."), ...files("groups").filter((name) => name !== groupDevices), ...files("limits"), ...files("peer-finish"), ...files("apps"), ...files("app-data"), ...files("outbox"), ...files("chat"), ...files("backup").filter((name) => name !== backupDevices), retry])("%s", async (file) => {
    const scenario = parseScenario(JSON.parse(readFileSync(new URL(file, scenarioDir), "utf8")));
    const world = buildWorld(scenario.cast, previousPeers(scenario), scenario.peers);
    try {
      for (const name of scenario.cast) {
        for (const [id, displayName] of Object.entries(scenario.peers?.[name]?.apps ?? {})) {
          const result = await world.peers[name].apps.register({ id, name: displayName });
          if (!result.ok) throw new Error(`could not seed ${name}'s app ${id}: ${result.detail}`);
        }
      }
      expectScenarioPasses(await runScenario(scenario, world.env));
      expectDeclaredNotices(scenario);
    } finally {
      await Promise.all(Object.values(world.peers).map((peer) => peer.close()));
    }
  });

  it.each([...files("devices").filter((name) => name !== retry), groupDevices, backupDevices])("%s", async (file) => {
    const scenario = parseDeviceScenario(JSON.parse(readFileSync(new URL(file, scenarioDir), "utf8")));
    const world = await buildDeviceWorld(scenario);
    try {
      expectScenarioPasses(await runScenario(scenario, world.env));
    } finally {
      await Promise.all(Object.values(world.peers).map((peer) => peer.close()));
    }
  });
});
