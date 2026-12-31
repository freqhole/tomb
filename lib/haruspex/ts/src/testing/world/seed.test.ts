import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { createSeqIds } from "../peer/cast.js";
import { createManualClock } from "../peer/clock.js";
import { createLoopbackNetwork } from "../peer/loopback.js";
import { peerKeyFromNodeId } from "../../transport/node-key.js";
import type { Peer } from "../../peer/api.js";
import { createBootstrap } from "../../peer/bootstrap/bootstrap.js";
import { personaCommandNames, world as castWorld } from "./world.generated.js";
import { seedBootstrap } from "./seed.js";
import { pairThread } from "../../peer/core/chat/content.js";
import type { PeerKey } from "../../identity/index.js";

function fixture(file: string): unknown {
  return JSON.parse(readFileSync(new URL(`../../../../rust/fixtures/world/${file}.json`, import.meta.url), "utf8"));
}

function vocabulary(): { commands: Record<string, unknown> } {
  return JSON.parse(readFileSync(new URL("../../../../rust/fixtures/world/vocabulary.json", import.meta.url), "utf8"));
}

const opened: Peer[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map(peer => peer.close()));
});

function harness() {
  const clock = createManualClock();
  const network = createLoopbackNetwork({ clock });
  const messages: string[] = [];
  function ports(name: string, world: unknown = castWorld, seed?: string) {
    return seedBootstrap(world, name, {
      clock, ids: createSeqIds(name), storage: "memory",
      transport({ node_id }) {
        const key = peerKeyFromNodeId(node_id);
        if (key === undefined) throw new Error("invalid test node id");
        const transport = network.transportFor(key);
        return {
          ...transport,
          async dial(to) {
            const result = await transport.dial(to);
            if (!result.ok) return result;
            const { stream } = result;
            return { ok: true, stream: { ...stream, async send(bytes) {
              const frame: { type?: string } = JSON.parse(new TextDecoder().decode(bytes));
              if (frame.type !== undefined) messages.push(frame.type);
              await stream.send(bytes);
            } } };
          },
        };
      },
    }, seed);
  }
  return {
    clock, network, messages, ports,
    async open(name: string, world?: unknown, seed?: string) {
      const bootstrap = createBootstrap(ports(name, world, seed));
      const outcome = await bootstrap.open();
      const state = bootstrap.state();
      if (state.phase !== "ready") throw new Error(`seed did not open: ${JSON.stringify(outcome)}`);
      opened.push(state.peer);
      return state.peer;
    },
  };
}

it("packages the shared world and scenario vocabulary without drift", () => {
  expect(castWorld).toEqual(fixture("world"));
  expect(personaCommandNames).toEqual(Object.keys(vocabulary().commands));
});

it("materializes the named welcome seed without changing the default world", async () => {
  const { open, clock, ports } = harness();
  clock.advance(castWorld.seeds.welcome.now - clock.now());
  const nancy = await open("nancy", undefined, "welcome");
  const butch = await open("butch", undefined, "welcome");
  const view = await nancy.snapshot();
  expect(view.friends.groups.flatMap(group => group.friends).map(friend => friend.person.name))
    .toEqual(expect.arrayContaining(["sluggo", "fritzi", "rollo", "irma", "oona goosepimple", "phil fumble", "agnes"]));
  // butch's block reaches nancy the same way a removal does: she quietly no longer has him as a friend.
  expect(view.friends.groups.flatMap(group => group.friends).map(friend => friend.person.name)).not.toContain("butch");
  expect(view.groups.owned.map(group => group.name)).toEqual(expect.arrayContaining(["record club", "neighbors"]));
  expect(view.groups.invites.map(invite => invite.group.name)).toContain("friends of rollo");
  expect((await butch.snapshot()).blocked.some(person => person.id === nancy.key)).toBe(true);
  expect(() => ports("nancy", undefined, "missing")).toThrow("unknown world seed: missing");
});

it("rejects named seed state that refers to unknown people", () => {
  const { ports } = harness();
  const welcome = castWorld.seeds.welcome;
  for (const [invalid, message] of [
    [{ ...welcome, offline: ["missing"] }, "unknown seed person: missing"],
    [{ ...welcome, apps: { missing: ["app"] } }, "unknown seed person: missing"],
    [{ ...welcome, statuses: { missing: { text: "hello" } } }, "unknown seed person: missing"],
    [{ ...welcome, blocks: [{ owner: "nancy", peer: "missing" }] }, "invalid seed block: nancy and missing"],
  ] as const) {
    expect(() => ports("nancy", { ...castWorld, seeds: { welcome: invalid } }, "welcome")).toThrow(message);
  }
});

it("seeds two local shares addressed only to nancy", async () => {
  const { open } = harness();
  const nancy = await open("nancy");
  const sluggo = await open("sluggo");
  expect((await nancy.snapshot()).shares).toEqual({ unread: 2, total: 2 });
  expect((await sluggo.snapshot()).shares).toEqual({ unread: 0, total: 0 });
});

it("seeds owner, member, and pending-invite group views without sending group traffic", async () => {
  const { open, network, messages } = harness();
  const groupIds = fixture("group-keys") as Record<string, string>;
  const nancy = await open("nancy");
  const sluggo = await open("sluggo");
  const rollo = await open("rollo");
  const fritzi = await open("fritzi");
  await network.settle();

  const nancyGroups = (await nancy.snapshot()).groups;
  expect(nancyGroups.owned).toMatchObject([{ name: "record club", members: [{ person: { name: "sluggo" } }] }]);
  expect(nancyGroups.invites).toMatchObject([{ group: { name: "neighbors" } }]);
  expect(nancyGroups.owned[0].id).toBe(groupIds["record club"]);
  expect(nancyGroups.invites[0].group.id).toBe(groupIds.neighbors);
  expect((await sluggo.snapshot()).groups.memberOf).toMatchObject([{ name: "record club" }]);
  expect((await sluggo.snapshot()).groups.memberOf[0]).not.toHaveProperty("members");
  expect((await rollo.snapshot()).groups.owned).toMatchObject([{ name: "neighbors" }]);
  expect((await fritzi.snapshot()).groups).toEqual({ owned: [], memberOf: [], invites: [] });
  expect(messages.filter(message => message.startsWith("haruspex:group-"))).toEqual([]);

  const invite = nancyGroups.invites[0];
  if (!invite) throw new Error("missing seeded group invitation");
  expect(await nancy.groups.respondToInvite(invite.id, "accept")).toEqual({ ok: true });
  await network.settle();
  expect((await rollo.snapshot()).groups.owned[0].members)
    .toMatchObject([{ person: { name: "nancy" } }]);
  expect(messages).toContain("haruspex:group-reply");
});

it("matches the group id vectors and rejects a group member who is not the owner's friend", async () => {
  const vectors = fixture("group-keys") as Record<string, string>;
  expect(Object.fromEntries(castWorld.groups.map(group => [
    group.name, `group-${group.name.toLowerCase().replaceAll(" ", "-")}`,
  ]))).toEqual(vectors);

  const transport = vi.fn();
  const invalid = {
    ...castWorld,
    groups: [{ ...castWorld.groups[0], members: ["fritzi"] }],
  };
  const bootstrap = createBootstrap(seedBootstrap(invalid, "nancy", {
    clock: createManualClock(), ids: createSeqIds("nancy"), storage: "memory", transport,
  }));
  expect(await bootstrap.open()).toMatchObject({
    ok: false, reason: "failed", detail: expect.stringContaining("not a friend of its owner"),
  });
  expect(bootstrap.state().phase).toBe("failed");
  expect(transport).not.toHaveBeenCalled();
});

it("opens every cast member with the frozen key, profile, settings and active genesis device", async () => {
  const { open } = harness();
  const vectors = Object.fromEntries(await Promise.all(Object.entries(castWorld.people).map(async ([name, person]) => {
    const peer = await open(name);
    const snapshot = await peer.snapshot();
    expect(await peer.profile.get()).toMatchObject({
      name: person.name, bio: person.bio, accent: person.accent,
      status: "status" in person ? person.status : null,
    });
    const settings = castWorld.settings[name as keyof typeof castWorld.settings];
    expect(snapshot).toMatchObject({
      reachability: settings.reachability,
      presence: { audience: settings.presenceAudience },
      devices: { currentKey: peer.key, entries: [{ key: peer.key, isCurrent: true, status: "active" }] },
    });
    expect(snapshot.devices.entries).toHaveLength(1);
    return [name, peer.key];
  })));
  expect(vectors).toEqual(fixture("keys"));
});

it("seeds only the local view, including tagged friends and both views of the pending request", async () => {
  const { open } = harness();
  const nancy = await open("nancy");
  const fritzi = await open("fritzi");
  const snapshot = await nancy.snapshot();
  expect(snapshot.friends.groups[0].friends).toMatchObject([
    { person: { name: "rollo", accent: 3 }, tags: [] },
    { person: { name: "sluggo", accent: 1 }, tags: ["neighbors", "record club"] },
  ]);
  expect(snapshot.requests.incoming.filter(request => request.status === "pending")).toMatchObject([
    { person: { id: fritzi.key, name: "fritzi" } },
  ]);
  const stranger = await fritzi.snapshot();
  expect(stranger.friends.groups[0].friends).toEqual([]);
  expect(stranger.requests.incoming).toEqual([]);
  expect(stranger.requests.outgoing).toMatchObject([
    { status: "pending", person: { id: nancy.key, name: "nancy" } },
  ]);
});

it("seeds a silent ignore only for the chosen owner", async () => {
  const { open, network } = harness();
  const fritzi = await open("fritzi");
  const sluggo = await open("sluggo");
  const rollo = await open("rollo");
  expect(await fritzi.addFriend(sluggo.key)).toEqual({ ok: true });
  expect(await fritzi.addFriend(rollo.key)).toEqual({ ok: true });
  await network.settle();
  const { requests, findings } = await sluggo.snapshot();
  expect(requests.incoming.some(({ person }) => person.id === fritzi.key)).toBe(false);
  const suppressed = findings.find(({ code }) => code === "requests_suppressed");
  expect(suppressed?.count).toBeGreaterThan(0);
  expect(suppressed?.detail).toMatch(/^\d+ requests? suppressed$/);
  expect((await rollo.snapshot()).requests.incoming).toMatchObject([{ status: "pending", person: { id: fritzi.key } }]);
});

it("two independently seeded friends see each other online without sending friend requests or outcomes", async () => {
  const { network, messages, open } = harness();
  const nancy = await open("nancy");
  const sluggo = await open("sluggo");
  await network.settle();
  // sluggo pushes his seeded status while nancy is up; nancy's went out before sluggo started and
  // nothing asks for a profile on reconnect, so sluggo does not see hers.
  expect((await nancy.snapshot()).friends.groups[0].friends).toContainEqual(
    expect.objectContaining({
      person: expect.objectContaining({ id: sluggo.key, status: castWorld.people.sluggo.status }), presence: "online",
    }),
  );
  expect((await sluggo.snapshot()).friends.groups[0].friends).toContainEqual(
    expect.objectContaining({ person: expect.objectContaining({ id: nancy.key }), presence: "online" }),
  );
  expect(messages).toContain("heartbeat");
  expect(messages.filter(message => ["friend-request", "friend-accept", "friend-reject"].includes(message))).toEqual([]);
  const { chat } = await nancy.snapshot();
  expect(chat.threads.map(({ id, unread, members }) => ({
    derived: id === pairThread(nancy.key, members[0].id as PeerKey), unread, members: members.map(({ name }) => name),
  }))).toEqual([
    { derived: true, unread: 2, members: ["rollo"] }, { derived: true, unread: 1, members: ["sluggo"] },
  ]);
  expect((await sluggo.snapshot()).chat.unreadTotal).toBe(0);
});

it("nancy and fritzi become friends by the real add-friend flow", async () => {
  const { open, network, messages } = harness();
  const nancy = await open("nancy");
  const fritzi = await open("fritzi");

  expect(await nancy.addFriend(fritzi.key, "hello")).toEqual({ ok: true });
  await network.settle();
  expect((await nancy.snapshot()).friends.groups[0].friends.some(friend => friend.person.id === fritzi.key)).toBe(true);
  expect((await fritzi.snapshot()).friends.groups[0].friends.some(friend => friend.person.id === nancy.key)).toBe(true);
  expect(messages).toEqual(expect.arrayContaining(["friend-request", "friend-accept"]));
});

it("the pending request can also be accepted when the two apps boot at different times", async () => {
  const { clock, open, network } = harness();
  const nancy = await open("nancy");
  clock.advance(120_000);
  const fritzi = await open("fritzi");
  const pending = (await nancy.snapshot()).requests.incoming.find(request => request.status === "pending");
  if (!pending) throw new Error("missing seeded pending request");
  expect(await nancy.respondToRequest(pending.id, "accept")).toEqual({ ok: true });
  await network.settle();
  expect((await fritzi.snapshot()).friends.groups[0].friends).toMatchObject([{ person: { id: nancy.key } }]);
});

it("two memory bootstraps get identical keys without sharing their state", async () => {
  const nancy = await harness().open("nancy");
  const other = await harness().open("nancy");
  expect(other.key).toBe(nancy.key);
  expect(await nancy.profile.update({ accent: 11 })).toEqual({ ok: true });
  expect((await other.profile.get()).accent).toBe(castWorld.people.nancy.accent);
});

it("fails bootstrap before transport startup if a friend edge tag fails validation", async () => {
  const transport = vi.fn();
  const invalid = {
    ...castWorld,
    friends: castWorld.friends.map(friend =>
      friend.from === "nancy" && friend.to === "sluggo" ? { ...friend, tags: [" "] } : friend),
  };
  const bootstrap = createBootstrap(seedBootstrap(invalid, "nancy", {
    clock: createManualClock(), ids: createSeqIds("nancy"), storage: "memory", transport,
  }));
  expect(await bootstrap.open()).toMatchObject({ ok: false, reason: "failed", detail: expect.stringContaining("a tag is 1 to 32") });
  expect(bootstrap.state().phase).toBe("failed");
  expect(transport).not.toHaveBeenCalled();
});

it("fails bootstrap if persona labels do not match world people", async () => {
  const transport = vi.fn();
  const invalid = { ...castWorld, personas: { ...castWorld.personas, extra: {} } };
  expect(() => seedBootstrap(invalid, "nancy", {
    clock: createManualClock(), ids: createSeqIds("nancy"), storage: "memory", transport,
  })).toThrow(/personas must match the people/);
  expect(transport).not.toHaveBeenCalled();
});
