import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "vitest";
import { parsePeerKey } from "../../../identity/index.js";
import type { ProfileResponseMessage } from "../../../protocol/messages.js";
import type { ProfilePolicy } from "../../../social/profile/profile.js";
import { castAddressSigner, castByKey, isCastAddress } from "../../../testing/peer/cast.js";
import { buildDeviceWorld } from "../../../testing/peer/device-world.js";
import { expectScenarioPasses, parseDeviceScenario, runScenario } from "../../../testing/peer/scenario.js";
import { buildAddressWorld } from "../../../testing/peer/world.js";
import { decodeWire, encodeWire } from "../relay/session.js";
import type { ProfilePatch } from "./rules.js";

const dir = new URL("../../../../../rust/fixtures/scenarios/profile/", import.meta.url);
const files = readdirSync(dir).filter((file) => file.endsWith(".json")).sort();
// every peer in these scenarios runs an app that shows its "game" namespace to friends only.
const app: ProfilePolicy = { disclosure: [{ audience: "friend", fields: ["ext:game"] }] };
const versions = (ext: Readonly<Record<string, { v: number } | number>> = {}) =>
  Object.entries(ext).map(([namespace, value]) => `${namespace}:${typeof value === "number" ? value : value.v}`).sort().join(",");

describe("shared profile scenarios", () => {
  it.each(files)("%s", async (file) => {
    const scenario = parseDeviceScenario(JSON.parse(readFileSync(new URL(file, dir), "utf8")));
    const world = scenario.cast.some((name) => name.includes(".")) ? await buildDeviceWorld(scenario)
      : buildAddressWorld(scenario.cast, undefined, scenario.peers, () => ({ profileDisclosure: app }));
    for (const name of scenario.cast) {
      const { network, peers, adapters } = world;
      const adapter = adapters[name];
      let profileReply: unknown;
      adapters[name] = {
        ...adapter,
        async run(command, args) {
          if (command === "setProfile") {
            const result = await peers[name].profile.update(args.patch as ProfilePatch);
            const error = result.ok ? undefined : result.reason === "invalid_profile" ? result.error : result.reason;
            return error === args.refused ? { ok: true } : { ok: false, error: `expected ${String(args.refused)}, got ${String(error)}` };
          }
          if (command !== "probeProfile" || !isCastAddress(args.to)) return adapter.run(command, args);
          const dial = await network.transportFor(castAddressSigner(name).key).dial(castAddressSigner(args.to).key);
          if (!dial.ok) return { ok: false, error: "could not dial profile probe" };
          try {
            await dial.stream.send(encodeWire({ type: "profile-request", v: 1 }));
            const response = await dial.stream.frames()[Symbol.asyncIterator]().next();
            const reply = response.done ? undefined : decodeWire(response.value) as ProfileResponseMessage | undefined;
            profileReply = reply === undefined ? "silent" : {
              name: reply.username, bio: reply.bio, avatar: reply.avatarDataUrl, accent: reply.accentColor ?? null,
              ext: versions(reply.ext as Record<string, { v: number }> | undefined),
            };
          } finally { dial.stream.close(); }
          return { ok: true };
        },
        async view() {
          const [snap, own] = [await peers[name].snapshot(), await peers[name].profile.get()];
          return {
            ...await adapter.view(),
            profile: { ...own, ext: versions(own.ext) },
            cards: Object.fromEntries(snap.friends.groups.flatMap(({ friends }) => friends.map(({ person }) => {
              const key = parsePeerKey(person.id);
              return [key.ok ? castByKey(key.peer_key)?.name ?? person.id : person.id,
                { name: person.name, bio: person.bio ?? null, accent: person.accent ?? null, ext: versions(person.ext) }];
            }))),
            profileReply,
          };
        },
      };
    }
    try {
      expectScenarioPasses(await runScenario(scenario, world.env));
    } finally {
      await Promise.all(Object.values(world.peers).map((peer) => peer.close()));
    }
  });
});
