import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { createMemoryDeviceOpStore } from "../../devices/memory.js";
import { createAddKey, createGenesis, createRemoveKey } from "../../devices/statement.js";
import { createMemoryKnockStore } from "../../knock/memory.js";
import type { FreqholeRole } from "../../permissions/index.js";
import { encodeRequesterKnockOutcomeV1 } from "../../protocol/client/requester-knock.js";
import { AppAccessReplySchema, AppAccessRequestSchema, AppLeaveRequestSchema, type AppLeaveReply } from "../../protocol/codegen/schema.js";
import { claimlessDecision } from "../../social/core/decide-shared.js";
import { UnixMillisSchema } from "../../social/core/primitives.js";
import { REQUEST_PROFILE_KEY } from "../../social/profile/contact-profile.js";
import { buildAddressWorld, buildWorld } from "../../testing/peer/world.js";
import { createLoopbackChannel } from "../../testing/peer/bridge-channel.js";
import { cast, castAddressSigner, castSigner } from "../../testing/peer/cast.js";
import { createProbe } from "../../testing/peer/probe.js";
import { settleScenario } from "../../testing/peer/scenario.js";
import { joinedAppSchema } from "../joined-apps/schema.js";
import { createRemotePeer } from "../remote.js";
import { scopeFor } from "./ids.js";
import { writeJoinedApp } from "./joined-apps.js";
import { decodeWire, encodeWire } from "./relay/session.js";

const fixture = joinedAppSchema.array().parse(JSON.parse(readFileSync(
  new URL("../../../../rust/fixtures/access/joined-apps.json", import.meta.url), "utf8",
)));
const encode = (body: unknown) => new TextEncoder().encode(JSON.stringify(body));
const decode = (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(bytes));

it("only persists the first allowed profile from an authenticated app knock", async () => {
  const ops = createMemoryDeviceOpStore();
  for (const name of ["nancy", "sluggo", "rollo"] as const) {
    await ops.put(cast[name].key, [await createGenesis(castSigner(name))]);
  }
  const knocks = createMemoryKnockStore();
  const world = buildAddressWorld(["nancy", "sluggo"], undefined, {
    sluggo: { resourcePolicies: { wall: { v: 1, knock: "anyone", memberInvites: false } } },
  }, name => ({ devices: { identity: cast[name].key, ops }, ...(name === "sluggo" && { knockStore: knocks }) }));
  const { peers: { nancy, sluggo }, network, env } = world;
  const scope = { kind: "resource", resourceId: "wall" } as const;
  const bio = `${"𝄞\n".repeat(999)}𝄞𝄞`;
  const message = `${"𝄞\"\\\n".repeat(249)}𝄞"\\𝄞`;
  try {
    const tx = await world.stores.nancy.begin();
    const { policy } = await tx.load(scopeFor(nancy.key, []));
    await tx.apply(claimlessDecision([{
      op: "upsert", record: { kind: "social_policy", record: {
        ...policy, rev: policy.rev + 1,
        profile: { disclosure: [{ audience: "stranger", fields: ["name", "bio", "apps"] }] },
        appBounds: { ...policy.appBounds, allowedProfileFields: ["bio", "apps"] },
      } },
    }]).delta);
    await tx.commit();
    expect(await nancy.profile.update({
      name: "private name", bio, status: { text: "not on the card" },
      ext: { game: { v: 1 } },
    })).toEqual({ ok: true });

    expect(await nancy.access.knockForApp("wall", sluggo.key, scope, `${message}𝄞`))
      .toMatchObject({ ok: false, reason: "refused" });
    const sent = await nancy.access.knockForApp("wall", sluggo.key, scope, message);
    expect(sent.ok).toBe(true);
    if (!sent.ok) throw new Error(sent.detail);
    const retry = (knockId: string) => encodeWire({
      type: "knock-request", v: 1, nodeId: nancy.key, app: "wall", scope, knockId,
      message, ext: { [REQUEST_PROFILE_KEY]: { name: "replacement" } },
    });
    await expect(createProbe(network.transportFor(cast.rollo.key)).raw(sluggo.key, retry("forged")))
      .resolves.toEqual({ ok: true });
    await expect(createProbe(network.transportFor(nancy.key)).raw(sluggo.key, retry(sent.value)))
      .resolves.toEqual({ ok: true });
    await settleScenario(env);
    expect(await knocks.getKnock("forged")).toBeNull();
    expect(await knocks.getKnock(sent.value)).toMatchObject({ nodeId: nancy.key, status: "pending", message });
    expect((await knocks.getKnock(sent.value))?.metadata?.[REQUEST_PROFILE_KEY])
      .toEqual({ name: "", bio, avatar: null, accent: null });
    expect((await nancy.snapshot()).access.joinedApps).toEqual([]);
    const hostSnapshot = await sluggo.snapshot();
    expect(hostSnapshot.access.knocksIn[0]).toMatchObject({ message, profile: { name: "", bio, avatar: null, accent: null } });
    expect(hostSnapshot.friends.groups.flatMap(({ friends }) => friends)).toEqual([]);
  } finally {
    await Promise.all([nancy.close(), sluggo.close()]);
  }
});

it("lists two authority-qualified joins after restart and removes only one", async () => {
  const { clock, network, peers: { nancy: bob } } = buildWorld(["nancy"]);
  const stops = fixture.map(({ authority }) => network.transportFor(authority).onStream(async (_, stream) => {
    try {
      for await (const frame of stream.frames()) {
        const access = AppAccessRequestSchema.safeParse(decode(frame));
        if (access.success) {
          await stream.send(encode({ ...access.data, type: "haruspex:app-access-reply", hasAccess: true }));
          return;
        }
        const request = decodeWire(frame);
        if (request?.type === "hello") {
          await stream.send(encodeWire({ type: "hello-ok", v: 1, nodeId: authority,
            capabilities: { browse: "knock", features: {} } }));
          continue;
        }
        if (request?.type !== "invite-request") continue;
        await stream.send(encodeWire({
          type: "invite-reply", v: 1, requestId: request.requestId, resourceId: request.resourceId,
          status: request.op === "inspect" ? "available" : "joined", role: "member", bound: false,
        }));
      }
    } finally {
      stream.close();
    }
  }));
  try {
    await bob.apps.register({ id: "wall", name: "registry metadata" });
    expect((await bob.snapshot()).access.joinedApps).toEqual([]);
    for (const { authority, app, joined_at } of fixture) {
      clock.advance(joined_at - clock.now());
      const input = { authority, resource: app, code: "secret_invite_0123456789" };
      expect(await bob.invites.inspect(input)).toMatchObject({ status: "available" });
      expect((await bob.snapshot()).access.joinedApps).not.toContainEqual(expect.objectContaining({ authority }));
      expect(await bob.invites.redeem(input)).toMatchObject({ status: "joined" });
    }
    await bob.restart();
    expect((await bob.snapshot()).access.joinedApps).toEqual(fixture);
    const [alice] = fixture;
    expect(await bob.access.removeJoinedApp(alice.authority, alice.app)).toEqual({ ok: true });
    await bob.restart();
    expect((await bob.snapshot()).access.joinedApps).toEqual(fixture.slice(1));
    expect(await bob.apps.list()).toMatchObject({ ok: true, value: [{ id: "wall", name: "registry metadata" }] });
  } finally {
    stops.forEach(stop => stop());
    await bob.close();
  }
});

it.each(["pushed", "polled"])("joins only from a pending app knock's verified authority (%s)", async (mode) => {
  const { nancy, sluggo, rollo } = cast;
  const linked = castAddressSigner("sluggo.phone");
  const ops = createMemoryDeviceOpStore();
  const root = castSigner("sluggo");
  const genesis = await createGenesis(root);
  const added = await createAddKey(sluggo.key, root, linked, [genesis.id], UnixMillisSchema.parse(0));
  const nancyGenesis = await createGenesis(castSigner("nancy"));
  await ops.put(sluggo.key, [genesis, added]);
  await ops.put(nancy.key, [nancyGenesis]);
  const world = buildAddressWorld(["nancy"], undefined, { nancy: { reachability: "default" } }, () => ({
    devices: { identity: nancy.key, ops }, knockStore: createMemoryKnockStore(),
  }));
  const { peers: { nancy: member }, network, env } = world;
  const authorityTransport = network.transportFor(linked.key);
  const probe = createProbe(authorityTransport);
  let accepted = false;
  const outcome = (knockId: string, app = "wall") =>
    encodeWire(encodeRequesterKnockOutcomeV1({ knockId, app, status: "accepted" }));
  const stop = authorityTransport.onStream(async (from, stream) => {
    try {
      for await (const frame of stream.frames()) {
        const request = decodeWire(frame);
        if (request?.type === "hello") {
          await stream.send(encodeWire({ type: "hello-ok", v: 1, nodeId: sluggo.key,
            capabilities: { browse: "knock", features: {} } }));
          continue;
        }
        if (request?.type !== "knock-request") continue;
        expect([from, request.nodeId, request.authority]).toEqual([nancy.key, nancy.key, [nancyGenesis]]);
        expect(request.ext?.[REQUEST_PROFILE_KEY]).toBeUndefined();
        await stream.send(accepted ? outcome(request.knockId) : encodeWire({
          type: "knock-ack", v: 1, knockId: request.knockId, ackerNodeId: sluggo.key,
        }));
        return;
      }
    } finally {
      stream.close();
    }
  });
  try {
    const knocked = await member.access.knockForApp("wall", sluggo.key, { kind: "resource", resourceId: "wall" });
    expect(knocked.ok).toBe(true);
    if (!knocked.ok) throw new Error(knocked.detail);
    const id = knocked.value;

    await probe.raw(nancy.key, outcome(id, "other"));
    await probe.raw(nancy.key, outcome("unrelated"));
    await createProbe(network.transportFor(rollo.key)).raw(nancy.key, outcome(id));
    await settleScenario(env);
    expect((await member.snapshot()).access).toMatchObject({ joinedApps: [], knocksOut: [{ status: "pending" }] });

    if (mode === "polled") {
      accepted = true;
      network.setOnline(nancy.key, false);
      network.setOnline(nancy.key, true);
    } else {
      await probe.raw(nancy.key, outcome(id));
    }
    await settleScenario(env);
    const snapshot = await member.snapshot();
    expect(snapshot.access).toMatchObject({
      joinedApps: [{ authority: sluggo.key, app: "wall" }], knocksOut: [{ status: "accepted" }],
    });
    expect(snapshot.friends.groups.flatMap(({ friends }) => friends)).toEqual([]);

    const received = vi.fn();
    await member.as("wall").subscribe(received);
    const data = new TextEncoder().encode('{"type":"wall:data","v":1,"body":"from linked host"}');
    await probe.raw(nancy.key, data);
    await probe.send(nancy.key, "hello", undefined);
    await settleScenario(env);
    expect(received).toHaveBeenCalledExactlyOnceWith({ app: "wall", from: sluggo.key, body: "from linked host" });
    expect(probe.read()?.replies).toBe(0);

    await ops.put(sluggo.key, [await createRemoveKey(sluggo.key, root, linked.key, [added.id], world.clock.now())]);
    await probe.raw(nancy.key, data);
    await settleScenario(env);
    expect(received).toHaveBeenCalledTimes(1);

    expect(await member.access.removeJoinedApp(sluggo.key, "wall")).toEqual({ ok: true });
    const rootProbe = createProbe(network.transportFor(sluggo.key));
    await rootProbe.raw(nancy.key, outcome(id));
    await rootProbe.raw(nancy.key, data);
    await settleScenario(env);
    expect((await member.snapshot()).access.joinedApps).toEqual([]);
    expect(received).toHaveBeenCalledTimes(1);
  } finally {
    stop();
    await member.close();
  }
});

it("leaves only the exact joined app after one authenticated confirmation", async () => {
  const { clock, network, stores, peers: { nancy } } = buildWorld(["nancy"]);
  const [home, away] = fixture;
  const route = [home.authority, home.app] as const;
  const seen = vi.fn();
  let reply: (confirmation: AppLeaveReply) => Uint8Array | undefined;
  const stop = network.transportFor(home.authority).onStream(async (from, stream) => {
    try {
      for await (const frame of stream.frames()) {
        const parsed = AppLeaveRequestSchema.safeParse(decode(frame));
        if (!parsed.success) return;
        const request = parsed.data;
        seen(from, request.app);
        const response = reply({
          type: "haruspex:app-leave-reply", v: 1, requestId: request.requestId, app: request.app, left: true,
        });
        if (response) await stream.send(response);
      }
    } finally {
      stream.close();
    }
  });
  try {
    for (const { authority, app, joined_at } of fixture) {
      clock.advance(joined_at - clock.now());
      await writeJoinedApp({ clock, store: stores.nancy }, authority, app, true);
    }
    network.setOnline(home.authority, false);
    expect(await nancy.access.leaveApp(...route)).toMatchObject({ ok: false, detail: "app authority is unreachable" });
    expect((await nancy.snapshot()).access.joinedApps).toEqual(fixture);
    expect(seen).not.toHaveBeenCalled();
    network.setOnline(home.authority, true);

    for (const corrupt of [
      (confirmation: AppLeaveReply) => encode({ ...confirmation, requestId: "wrong" }),
      (confirmation: AppLeaveReply) => encode({ ...confirmation, app: "other" }),
      (confirmation: AppLeaveReply) => encode({ ...confirmation, v: 2 }),
      (confirmation: AppLeaveReply) => new TextEncoder().encode(` ${" ".repeat(4096)}${JSON.stringify(confirmation)}`),
      () => Uint8Array.of(0xff, 0x7b),
    ]) {
      reply = corrupt;
      expect(await nancy.access.leaveApp(...route)).toMatchObject({ ok: false, detail: "app leave was not confirmed" });
      expect((await nancy.snapshot()).access.joinedApps).toEqual(fixture);
    }
    reply = confirmation => encode({ ...confirmation, left: false });
    expect(await nancy.access.leaveApp(...route)).toMatchObject({ ok: false, detail: "app leave refused" });
    expect((await nancy.snapshot()).access.joinedApps).toEqual(fixture);

    const stalled = new Promise<void>(resolve => { reply = () => { resolve(); return undefined; }; });
    const pending = nancy.access.leaveApp(...route);
    await stalled;
    clock.advance(5_000);
    expect(await pending).toMatchObject({ ok: false, detail: "app authority is unreachable" });
    expect((await nancy.snapshot()).access.joinedApps).toEqual(fixture);

    // exhaust the authority's unsolicited frame budget before the exact reply.
    const probe = createProbe(network.transportFor(home.authority));
    for (let i = 0; i < 21; i++) {
      await probe.raw(nancy.key, encode({ type: "test:unrelated", v: 1 }));
    }
    await network.settle();
    expect((await nancy.snapshot()).findings.some(row => row.code === "reachability_dropped")).toBe(true);
    reply = encode;
    expect(await nancy.access.leaveApp(...route)).toEqual({ ok: true });
    expect(await nancy.access.leaveApp(...route)).toMatchObject({ ok: false, detail: "app is not joined at this authority" });
    await nancy.restart();
    expect((await nancy.snapshot()).access.joinedApps).toEqual([away]);
    expect(seen.mock.calls).toEqual(Array.from({ length: 8 }, () => [nancy.key, home.app]));
    await network.settle();
  } finally {
    stop();
    await nancy.close();
  }
});

it("reconciles the exact joined app on refusal and reconnect, without reusing an old request", async () => {
  const knocks = createMemoryKnockStore();
  const { clock, network, stores, peers: { nancy } } = buildAddressWorld(["nancy"], undefined, undefined,
    () => ({ knockStore: knocks }));
  const [home, away] = fixture;
  const route = [home.authority, home.app] as const;
  const porch = { ...home, app: "porch" };
  const unrelated = [away, porch];
  const checks = vi.fn();
  const asked = vi.fn();
  const delivered = vi.fn();
  let mode: "granted" | "wrong_app" | "no_access" | "stall" = "granted";
  let stalled: (() => void) | undefined;
  const stops = [home.authority, away.authority].map(authority =>
    network.transportFor(authority).onStream(async (_, stream) => {
      try {
        for await (const frame of stream.frames()) {
          const probe = AppAccessRequestSchema.safeParse(decode(frame));
          if (probe.success) {
            const { requestId, app } = probe.data;
            checks(authority, app);
            const exact = authority === home.authority && app === home.app;
            if (exact && mode === "stall") {
              stalled?.();
              continue;
            }
            await stream.send(encode({
              type: "haruspex:app-access-reply", v: 1, requestId,
              app: exact && mode === "wrong_app" ? "other" : app,
              hasAccess: !exact || mode === "granted",
            }));
            return;
          }
          const knock = decodeWire(frame);
          if (knock?.type === "hello") {
            await stream.send(encodeWire({ type: "hello-ok", v: 1, nodeId: authority,
              capabilities: { browse: "knock", features: {} } }));
            continue;
          }
          if (knock?.type === "knock-request") {
            asked(authority, knock.knockId, knock.app, knock.message);
            await stream.send(encodeWire({ type: "knock-ack", v: 1, knockId: knock.knockId, ackerNodeId: authority }));
            return;
          }
          if ((decode(frame) as { type?: string }).type === `${home.app}:data`) delivered();
        }
      } finally {
        stream.close();
      }
    }));
  const joined = async () => (await nancy.snapshot()).access.joinedApps;
  try {
    const scope = { kind: "resource", resourceId: home.app } as const;
    const first = await nancy.access.knockForApp(home.app, home.authority, scope, "first request");
    if (!first.ok) throw new Error(first.detail);
    const accept = async (knockId: string) => {
      await createProbe(network.transportFor(home.authority)).raw(nancy.key,
        encodeWire(encodeRequesterKnockOutcomeV1({ knockId, app: home.app, status: "accepted" })));
      await network.settle();
    };
    await accept(first.value);
    for (const { authority, app } of unrelated) await writeJoinedApp({ clock, store: stores.nancy }, authority, app, true);
    expect(await joined()).toHaveLength(3);
    expect(await nancy.as(home.app).send(home.authority, "granted")).toBe("delivered");
    await network.settle();
    expect(delivered).toHaveBeenCalledTimes(1);

    network.setOnline(home.authority, false);
    expect(await nancy.as(home.app).send(home.authority, "offline")).toBe("unreachable");
    expect(await joined()).toHaveLength(3);
    network.setOnline(away.authority, false);
    checks.mockClear();
    network.setOnline(away.authority, true);
    await network.settle();
    expect(checks).toHaveBeenCalledExactlyOnceWith(away.authority, away.app);
    expect(await joined()).toHaveLength(3);

    mode = "wrong_app";
    network.setOnline(home.authority, true);
    await network.settle();
    expect(await nancy.access.checkAppAccess(...route)).toBe("unconfirmed");
    expect(await joined()).toHaveLength(3);

    mode = "stall";
    const sent = new Promise<void>(resolve => { stalled = resolve; });
    const timedOut = nancy.access.checkAppAccess(...route);
    await sent;
    clock.advance(5_000);
    expect(await timedOut).toBe("unconfirmed");
    expect(await joined()).toHaveLength(3);

    mode = "no_access";
    await createProbe(network.transportFor(away.authority)).raw(nancy.key,
      encode({ type: "haruspex:app-access-reply", v: 1, requestId: "unsolicited", app: home.app, hasAccess: false }));
    await network.settle();
    expect(await joined()).toHaveLength(3);
    expect(await nancy.as(home.app).send(home.authority, "refused")).toBe("refused");
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(await joined()).toEqual(expect.arrayContaining(unrelated.map(({ app, authority }) =>
      expect.objectContaining({ app, authority }))));
    expect(await joined()).toHaveLength(2);
    const second = await nancy.access.knockForApp(home.app, home.authority, scope, "new request");
    if (!second.ok) throw new Error(second.detail);
    expect(second.value).not.toBe(first.value);
    expect(asked).toHaveBeenLastCalledWith(home.authority, second.value, home.app, "new request");
    expect(await knocks.getKnock(first.value)).toMatchObject({ status: "accepted" });
    expect(await knocks.getKnock(second.value)).toMatchObject({ status: "pending" });

    mode = "granted";
    await accept(second.value);
    expect(await joined()).toHaveLength(3);
    network.setOnline(home.authority, false);
    mode = "no_access";
    expect(await joined()).toHaveLength(3);
    network.setOnline(home.authority, true);
    await network.settle();
    expect(await joined()).toHaveLength(2);
    await nancy.restart();
    expect(await joined()).toHaveLength(2);
  } finally {
    stops.forEach(stop => stop());
    await nancy.close();
  }
});

it("reads a snapshot while a joined app's host stays silent, then retires it on a later refusal", async () => {
  const { clock, network, stores, peers: { nancy } } = buildAddressWorld(["nancy"]);
  const [home, away] = fixture;
  let refuse!: () => Promise<void>;
  const asked = new Promise<void>(resolve => {
    network.transportFor(home.authority).onStream(async (_, stream) => {
      for await (const frame of stream.frames()) {
        const { requestId, app } = AppAccessRequestSchema.parse(decode(frame));
        refuse = () => stream.send(encode({ type: "haruspex:app-access-reply", v: 1, requestId, app, hasAccess: false }));
        resolve();
      }
    });
  });
  const changed = vi.fn();
  try {
    await nancy.idle();
    for (const { authority, app } of [home, away]) await writeJoinedApp({ clock, store: stores.nancy }, authority, app, true);
    nancy.subscribe(changed);
    network.setOnline(home.authority, false);
    network.setOnline(home.authority, true);
    await asked;
    const read = nancy.snapshot().then(snapshot => snapshot.access.joinedApps);
    const blocked = new Promise(resolve => setTimeout(resolve, 1_000, "blocked"));
    expect(await Promise.race([read, blocked])).toHaveLength(2);
    // change notices are batched on a timer turn, so let earlier ones land before counting.
    const flush = () => new Promise(resolve => setTimeout(resolve, 0));
    await flush();
    changed.mockClear();
    await refuse();
    await nancy.idle();
    await flush();
    expect(changed).toHaveBeenCalled();
    expect((await nancy.snapshot()).access.joinedApps).toEqual([expect.objectContaining({ app: away.app, authority: away.authority })]);
  } finally {
    await nancy.close();
  }
});

it("answers only a verified person about themselves, without distinguishing no-access cases", async () => {
  const ops = createMemoryDeviceOpStore();
  const phone = castAddressSigner("nancy.phone");
  const member = castSigner("nancy");
  const genesis = await createGenesis(member);
  const added = await createAddKey(member.key, member, phone, [genesis.id], UnixMillisSchema.parse(0));
  await ops.put(member.key, [genesis, added]);
  for (const name of ["sluggo", "rollo"] as const) await ops.put(cast[name].key, [await createGenesis(castSigner(name))]);
  let role: FreqholeRole | null = "member";
  const roleOf = vi.fn(async (identity: string) => identity === member.key ? role : null);
  const { clock, network, peers: { sluggo } } = buildAddressWorld(["sluggo"], undefined, undefined, () => ({
    devices: { identity: cast.sluggo.key, ops },
    adminAuthority: {
      withResource: async (resource, run) => resource.id === "wall" && resource.kind === "app"
        ? run({ identity: cast.sluggo.key, roleOf, dispatch: { dispatchOrThrow: vi.fn() } }) : undefined,
    },
  }));
  const request = { type: "haruspex:app-access-request", v: 1, requestId: "q", app: "wall" };
  async function ask(device: typeof phone.key, message: object = request) {
    const opened = await network.transportFor(device).dial(sluggo.key);
    if (!opened.ok) throw new Error("could not reach authority");
    const stream = opened.stream;
    try {
      await stream.send(encode(message));
      const next = await stream.frames()[Symbol.asyncIterator]().next();
      return next.done ? undefined : AppAccessReplySchema.parse(decode(next.value));
    } finally {
      stream.close();
    }
  }
  try {
    expect(await ask(phone.key)).toMatchObject({ hasAccess: true });
    expect(roleOf).toHaveBeenLastCalledWith(member.key);
    role = null;
    const removed = await ask(phone.key);
    role = "blocked";
    expect(await ask(phone.key)).toEqual(removed);
    expect(await ask(cast.rollo.key)).toEqual(removed);
    expect(removed).toEqual({ ...request, type: "haruspex:app-access-reply", hasAccess: false });
    roleOf.mockClear();
    expect(await ask(cast.fritzi.key)).toEqual(removed);
    expect(await ask(cast.rollo.key, { ...request, identity: member.key })).toBeUndefined();
    expect(await ask(cast.rollo.key, { ...request, app: "unowned" })).toBeUndefined();
    await ops.put(member.key, [await createRemoveKey(member.key, member, phone.key, [added.id], clock.now())]);
    expect(await ask(phone.key)).toBeUndefined();
    expect(roleOf).not.toHaveBeenCalled();
  } finally {
    await sluggo.close();
  }
});

it("does not dial to leave from an unbound local device", async () => {
  const ops = createMemoryDeviceOpStore();
  await ops.put(cast.nancy.key, [await createGenesis(castSigner("nancy"))]);
  const phone = "nancy.phone";
  const authority = cast.sluggo.key;
  const dial = vi.fn();
  const { peers, stores, clock } = buildAddressWorld([phone], transport => ({
    ...transport, dial: to => { dial(to); return transport.dial(to); },
  }), undefined, () => ({ devices: { identity: cast.nancy.key, ops } }));
  try {
    await writeJoinedApp({ clock, store: stores[phone] }, authority, "wall", true);
    expect(await peers[phone].access.leaveApp(authority, "wall")).toMatchObject({ ok: false });
    expect(dial).not.toHaveBeenCalledWith(authority);
    expect((await peers[phone].snapshot()).access.joinedApps).toMatchObject([{ authority, app: "wall" }]);
  } finally {
    await peers[phone].close();
  }
});

it("projects joined apps from a bridge and distinguishes leave from local removal", async () => {
  const { authority, app } = fixture[0];
  const call = vi.fn((request: { method: string }) => ({
    ok: true as const,
    value: request.method === "access_check_app" ? "no_access" : request.method.startsWith("access_") ? { ok: true } : {
      key: "33".repeat(32), name: "bob", edges: [], pendingRequests: [], outboundRequests: [], online: [],
      audience: "friends", reachability: "friends", findings: [],
      access: { knocksIn: [], knocksOut: [], consent: [], appGrants: [], joinedApps: fixture },
    },
  }));
  const bob = createRemotePeer(createLoopbackChannel(call));
  expect((await bob.snapshot()).access?.joinedApps).toEqual(fixture);
  await expect(bob.access.checkAppAccess(authority, app)).resolves.toBe("no_access");
  expect(call).toHaveBeenLastCalledWith({ method: "access_check_app", params: { authority, app } });
  await expect(bob.access.leaveApp(authority, app)).resolves.toEqual({ ok: true });
  expect(call).toHaveBeenLastCalledWith({ method: "access_leave_app", params: { authority, app } });
  const offline = createRemotePeer(createLoopbackChannel(() => ({
    ok: false, error: { code: "refused", message: "app authority is unreachable" },
  })));
  await expect(offline.access.leaveApp(authority, app)).resolves
    .toMatchObject({ ok: false, detail: "app authority is unreachable" });
  await expect(offline.access.checkAppAccess(authority, app)).resolves.toBe("unconfirmed");
  await expect(bob.access.removeJoinedApp(authority, app)).resolves.toEqual({ ok: true });
  expect(call).toHaveBeenLastCalledWith({ method: "access_remove_joined_app", params: { authority, app } });
});

it("passes the full app access introduction through the bridge only if within the scalar limit", async () => {
  const call = vi.fn(() => ({ ok: true as const, value: { ok: true, value: "knock-id" } }));
  const peer = createRemotePeer(createLoopbackChannel(call));
  const to = cast.sluggo.key;
  const scope = { kind: "resource", resourceId: "wall" } as const;
  const message = `${"𝄞\n".repeat(499)}𝄞𝄞`;
  await expect(peer.access.knockForApp("wall", to, scope, `${message}𝄞`))
    .resolves.toMatchObject({ ok: false, reason: "refused" });
  await expect(peer.access.knockForApp("wall", to, scope, message)).resolves.toEqual({ ok: true, value: "knock-id" });
  expect(call).toHaveBeenCalledExactlyOnceWith({ method: "access_knock", params: { app: "wall", to, scope, message } });
});
