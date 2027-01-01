import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AVATAR_FEATURES } from "../../../avatar/messages.js";
import { avatarHash } from "../../../avatar/value.js";
import { parsePeerKey } from "../../../identity/index.js";
import { claimlessDecision } from "../../../social/core/decide-shared.js";
import { castAddressSigner, castByKey, isCastAddress } from "../../../testing/peer/cast.js";
import { buildDeviceWorld } from "../../../testing/peer/device-world.js";
import { expectScenarioPasses, parseDeviceScenario, runScenario } from "../../../testing/peer/scenario.js";
import { buildAddressWorld } from "../../../testing/peer/world.js";
import type { Transport } from "../../../transport/ports.js";
import { decodeWire, encodeWire } from "../relay/session.js";

const picture = "data:image/png;base64,AA==";
const largePrefix = "data:image/png;x;base64,";
const dir = new URL("../../../../../rust/fixtures/scenarios/avatar/", import.meta.url);
const files = readdirSync(dir).filter((file) => file.endsWith(".json")).sort();

function rewriteAvatar(transport: Transport, rewrite: (data: string) => string | null): Transport {
  return {
    ...transport,
    onStream: (handler) => transport.onStream((peer, stream) => handler(peer, {
      ...stream,
      send(data) {
        const message = decodeWire(data);
        return stream.send(message?.type === "haruspex:avatar" && message.data !== null
          ? encodeWire({ ...message, data: rewrite(message.data) })
          : data);
      },
    })),
  };
}

describe("shared avatar scenarios", () => {
  it.each(files)("%s", async (file) => {
    const scenario = parseDeviceScenario(JSON.parse(readFileSync(new URL(file, dir), "utf8")));
    let now = () => 0;
    const world = scenario.cast.some((name) => name.includes(".")) ? await buildDeviceWorld(scenario)
      : buildAddressWorld(scenario.cast, (transport, name) => {
        if (name !== "nancy") return transport;
        if (scenario.name === "avatar-hash-mismatch-dropped")
          return rewriteAvatar(transport, () => "data:image/png;base64,AQ==");
        if (scenario.name === "avatar-replacement-keeps-old-bytes")
          return rewriteAvatar(transport, (data) => data !== picture && now() < 1700000030000 ? null : data);
        return transport;
      }, scenario.peers);
    now = world.env.clock.now;
    for (const name of scenario.cast) {
      const { network, peers, cores, stores, adapters } = world;
      const adapter = adapters[name];
      let avatarReply: unknown;
      adapters[name] = {
        ...adapter,
        async run(command, args) {
          if (command === "writeOwnAvatar") {
            await cores[name].writeOwnAvatar(typeof args.bytes === "number"
              ? largePrefix + "A".repeat(args.bytes - largePrefix.length) : picture);
          } else if (command === "probeAvatar" && isCastAddress(args.to)) {
            const from = castAddressSigner(name).key;
            const dial = await network.transportFor(from).dial(castAddressSigner(args.to).key);
            if (!dial.ok) throw new Error("could not dial avatar probe");
            try {
              const { stream } = dial;
              const frames = stream.frames()[Symbol.asyncIterator]();
              await stream.send(encodeWire({ type: "hello", v: 1, nodeId: from,
                capabilities: { browse: "knock", features: AVATAR_FEATURES } }));
              const first = await frames.next();
              if (first.done) avatarReply = "silent";
              else {
                const hello = decodeWire(first.value);
                expect(hello?.type).toBe("hello-ok");
                await stream.send(encodeWire({ type: "haruspex:avatar-request", v: 1, hash: avatarHash(picture) }));
                const response = await frames.next();
                const reply = response.done ? undefined : decodeWire(response.value);
                expect(reply?.type).toBe("haruspex:avatar");
                avatarReply = { advertised: hello?.type === "hello-ok" && hello.avatarBlobId !== undefined,
                  data: reply?.type === "haruspex:avatar" ? reply.data : undefined };
              }
            } finally { dial.stream.close(); }
          } else if (command === "hideAvatarFromFriends") {
            const tx = await stores[name].begin();
            try {
              const scope = { localPeer: peers[name].key, peers: [], recordKinds: ["social_policy"] as const, groupIds: [] };
              const { policy } = await tx.load(scope);
              await tx.apply(claimlessDecision([{
                op: "upsert", record: { kind: "social_policy", record: { ...policy,
                  rev: policy.rev + 1, profile: { disclosure: [{ audience: "friend", fields: [] }] },
                } },
              }]).delta);
              await tx.commit();
            } catch (error) { await tx.rollback(); throw error; }
          } else return adapter.run(command, args);
          return { ok: true };
        },
        async view() {
          const snap = await peers[name].snapshot();
          return {
            ...await adapter.view(),
            selfAvatarBytes: snap.self.avatar?.length,
            avatars: Object.fromEntries(snap.friends.groups.flatMap(({ friends }) => friends.map(({ person }) => {
              const key = parsePeerKey(person.id);
              return [key.ok ? castByKey(key.peer_key)?.name ?? person.id : person.id,
                person.avatarPending ? "pending" : person.avatar?.length ?? null];
            }))),
            invalidAvatarCount: snap.findings.filter(({ code }) => code === "avatar_invalid").length,
            avatarReply,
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
