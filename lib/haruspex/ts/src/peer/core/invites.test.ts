import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { avatarHash } from "../../avatar/value.js";
import { createMemoryDeviceOpStore } from "../../devices/memory.js";
import { createGenesis } from "../../devices/statement.js";
import { setLogSink } from "../../log.js";
import { claimlessDecision } from "../../social/core/decide-shared.js";
import { ScopeSchema } from "../../relay/admission/schema.js";
import { REQUEST_PROFILE_KEY } from "../../social/profile/contact-profile.js";
import { cast, castSigner } from "../../testing/peer/cast.js";
import { buildAddressWorld, buildWorld } from "../../testing/peer/world.js";
import { createLoopbackChannel } from "../../testing/peer/bridge-channel.js";
import { createRemotePeer } from "../remote.js";
import type { BridgeRequest } from "../ports.js";
import { checkIntent, directText } from "./admission.js";
import { scopeFor } from "./ids.js";
import { decodeWire, encodeWire } from "./relay/session.js";

const scenarios = z.array(z.object({
  name: z.string(), state: z.string(), steps: z.array(z.object({
    op: z.enum(["inspect", "redeem"]),
    status: z.enum(["available", "joined", "expired", "used_up", "revoked", "unavailable", "unreachable"]),
    uses: z.number(), receipts: z.number(),
  })),
})).parse(JSON.parse(readFileSync(new URL("../../../../rust/fixtures/invites/client.json", import.meta.url), "utf8")));

const input = { authority: cast.sluggo.key, resource: "wall", code: "secret_invite_0123456789" };
afterEach(() => { setLogSink(undefined); });

it.each(scenarios)("runs the shared invite client scenario: $name", async (scenario) => {
  const logs: string[] = [];
  setLogSink((_level, line) => logs.push(line));
  const world = buildWorld(["nancy"]);
  let index = 0;
  const requests: string[] = [];
  const stop = world.network.transportFor(cast.sluggo.key).onStream(async (_from, stream) => {
    try {
      for await (const frame of stream.frames()) {
        const request = decodeWire(frame);
        if (request?.type === "hello") {
          await stream.send(encodeWire({
            type: "hello-ok", v: 1, nodeId: cast.sluggo.key,
            capabilities: { browse: "knock", features: {} },
          }));
          continue;
        }
        if (request?.type !== "invite-request") continue;
        const step = scenario.steps[index++];
        expect(request).toMatchObject({ op: step.op, resourceId: input.resource, code: input.code });
        requests.push(request.op);
        await stream.send(encodeWire({
          type: "invite-reply", v: 1, requestId: request.requestId, resourceId: request.resourceId,
          status: step.status === "unreachable" ? "unavailable" : step.status,
          ...(["available", "joined"].includes(step.status) ? { role: "viewer" } : {}),
          bound: false,
        }));
      }
    } finally { stream.close(); }
  });
  if (scenario.state === "unreachable") world.network.setOnline(cast.sluggo.key, false);
  try {
    for (const step of scenario.steps) {
      const result = await world.peers.nancy.invites[step.op](input);
      expect(result.status).toBe(step.status);
      if (result.status === "available" || result.status === "joined") expect(result.role).toBe("viewer");
      const apps = await world.peers.nancy.apps.list();
      expect(apps).toMatchObject({
        ok: true, value: step.status === "joined" ? [expect.objectContaining({ id: "wall" })] : [],
      });
      expect((await world.peers.nancy.outbox.list()).items).toEqual([]);
      expect(JSON.stringify(await world.peers.nancy.notifications.list())).not.toContain(input.code);
    }
    expect(requests).toEqual(scenario.state === "unreachable" ? [] : scenario.steps.map(step => step.op));
    expect(logs.join("\n")).not.toContain(input.code);
  } finally {
    stop();
    await world.peers.nancy.close();
  }
});

it("carries signed device history and the disclosed card only on redeem", async () => {
  const nancy = castSigner("nancy");
  const genesis = await createGenesis(nancy);
  const ops = createMemoryDeviceOpStore();
  await ops.put(nancy.key, [genesis]);
  const world = buildAddressWorld(["nancy"], undefined, undefined, () => ({ devices: { identity: nancy.key, ops } }));
  const observed: unknown[] = [];
  const stop = world.network.transportFor(cast.sluggo.key).onStream(async (from, stream) => {
    for await (const frame of stream.frames()) {
      const request = decodeWire(frame);
      if (request?.type === "invite-request") {
        observed.push([from, request.op, request.authority, request.ext]);
        await stream.send(encodeWire({
          type: "invite-reply", v: 1, requestId: request.requestId,
          resourceId: request.resourceId, status: request.op === "inspect" ? "available" : "joined",
          role: "member", bound: false,
        }));
      }
      stream.close();
    }
  });
  try {
    const peer = world.peers.nancy;
    const tx = await world.stores.nancy.begin();
    const { policy } = await tx.load(scopeFor(nancy.key, []));
    await tx.apply(claimlessDecision([{
      op: "upsert", record: { kind: "social_policy", record: {
        ...policy, rev: policy.rev + 1, profile: { disclosure: [{ audience: "stranger", fields: ["bio", "avatar"] }] },
      } },
    }]).delta);
    await tx.commit();
    const picture = "data:image/png;base64,AA==";
    const bio = `${"𝄞\n".repeat(999)}𝄞𝄞`;
    expect(await peer.profile.update({ name: "private name", bio, avatar: picture, accent: 4 })).toEqual({ ok: true });
    await peer.apps.register({ id: "wall", name: "our wall", description: "kept" });
    expect(await peer.invites.inspect(input)).toMatchObject({ status: "available" });
    expect((await peer.snapshot()).access.joinedApps).toEqual([]);
    expect(await peer.invites.redeem(input)).toMatchObject({ status: "joined", role: "member" });
    expect(observed).toEqual([
      [nancy.key, "inspect", undefined, undefined],
      [nancy.key, "redeem", [genesis], {
        [REQUEST_PROFILE_KEY]: { name: "", bio, avatar: avatarHash(picture), accent: null },
        "haruspex.admission-intent": expect.anything(),
      }],
    ]);
    // the redeem's signed intent is the request it rides with: this app, code, applicant and device.
    const ext = (observed[1] as unknown[])[3] as Record<string, unknown>;
    const direct = { scope: { endpoint: cast.sluggo.key, app: "wall" }, op: "redeem" as const, code: input.code,
      applicant: nancy.key, device: nancy.key };
    expect(await checkIntent(ext, direct, directText(ext, ""), world.clock.now())).toMatchObject({
      kind: "verified", intent: { op: "redeem", app: "wall", code: input.code, applicant: nancy.key },
    });
    expect(await checkIntent(ext, { ...direct, code: "other_invite_0123456789" }, directText(ext, ""),
      world.clock.now())).toEqual({ kind: "refused" });
    expect((await peer.snapshot()).friends.groups.flatMap(({ friends }) => friends)).toEqual([]);
    expect(await peer.apps.list()).toMatchObject({
      ok: true, value: [{ id: "wall", name: "our wall", description: "kept" }],
    });
  } finally {
    stop();
    await world.peers.nancy.close();
  }
});

it("refuses invite evidence that is not the authority's, and keeps an expired offer direct", async () => {
  const fixture = JSON.parse(readFileSync(new URL("../../../../rust/fixtures/relay/v2/admission-request.json",
    import.meta.url), "utf8")) as { scope: unknown; offer: { token: string } };
  const { endpoint, app } = ScopeSchema.parse(fixture.scope);
  const world = buildWorld(["nancy"]);
  const offered = { authority: endpoint, resource: app, code: input.code, admission: fixture.offer.token };
  try {
    world.network.setOnline(endpoint, false);
    // the shared offer expired long before the fixture clock, so the request stays direct.
    expect(await world.peers.nancy.invites.inspect(offered)).toEqual({ status: "unreachable" });
    await expect(world.peers.nancy.invites.inspect({ ...offered, resource: "other" }))
      .rejects.toThrow("invalid invite request");
    await expect(world.peers.nancy.invites.redeem({ ...offered, admission: "AAAA" }))
      .rejects.toThrow("invalid invite request");
  } finally {
    await world.peers.nancy.close();
  }
});

it("ignores uncorrelated replies and times out without registering or queuing", async () => {
  const world = buildWorld(["nancy"]);
  let received = false;
  let closed = false;
  const stop = world.network.transportFor(cast.sluggo.key).onStream(async (_from, stream) => {
    try {
      for await (const frame of stream.frames()) {
        const request = decodeWire(frame);
        if (request?.type !== "invite-request") continue;
        await stream.send(encodeWire({
          type: "invite-reply", v: 1, requestId: `${request.requestId}-other`,
          resourceId: request.resourceId, status: "joined", role: "viewer", bound: false,
        }));
        await stream.send(encodeWire({
          type: "invite-reply", v: 1, requestId: request.requestId,
          resourceId: "other", status: "joined", role: "viewer", bound: false,
        }));
        received = true;
      }
    } finally { closed = true; stream.close(); }
  });
  try {
    const result = world.peers.nancy.invites.redeem(input);
    await vi.waitFor(() => { expect(received).toBe(true); });
    world.clock.advance(5_000);
    expect(await result).toEqual({ status: "unreachable" });
    await vi.waitFor(() => { expect(closed).toBe(true); });
    expect(await world.peers.nancy.apps.list()).toMatchObject({ ok: true, value: [] });
    expect((await world.peers.nancy.outbox.list()).items).toEqual([]);
  } finally {
    stop();
    await world.peers.nancy.close();
  }
});

it("validates the remote invite commands and never exposes raw bridge errors", async () => {
  const call = vi.fn(({ method }: BridgeRequest) => ({
    ok: true as const, value: method === "invites_inspect"
      ? { status: "available", role: "viewer", bound: false } : { status: "joined", role: "viewer" },
  }));
  const peer = createRemotePeer(createLoopbackChannel(call));
  expect(await peer.invites.inspect(input)).toMatchObject({ status: "available", role: "viewer" });
  expect(await peer.invites.redeem(input)).toEqual({ status: "joined", role: "viewer" });
  expect(call.mock.calls.map(([request]) => request)).toEqual([
    { method: "invites_inspect", params: input }, { method: "invites_redeem", params: input },
  ]);
  await expect(peer.invites.inspect({ ...input, code: "short" })).rejects.toThrow("invalid invite request");
  await expect(peer.invites.inspect(Object.assign({}, input, { relayHints: [cast.sluggo.key] })))
    .rejects.toThrow("invalid invite request");
  const broken = createRemotePeer(createLoopbackChannel(() => ({
    ok: false, error: { code: "failed", message: input.code },
  })));
  await expect(broken.invites.redeem(input)).rejects.toThrow(/^invite operation failed$/);
});
