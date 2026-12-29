import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { setLogSink } from "../../log.js";
import { cast } from "../../testing/peer/cast.js";
import { buildWorld } from "../../testing/peer/world.js";
import { createLoopbackChannel } from "../../testing/peer/bridge-channel.js";
import { createRemotePeer } from "../remote.js";
import type { BridgeRequest } from "../ports.js";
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

it("keeps local app metadata when redemption refreshes an existing registration", async () => {
  const world = buildWorld(["nancy"]);
  const stop = world.network.transportFor(cast.sluggo.key).onStream(async (_from, stream) => {
    for await (const frame of stream.frames()) {
      const request = decodeWire(frame);
      if (request?.type === "invite-request") {
        await stream.send(encodeWire({
          type: "invite-reply", v: 1, requestId: request.requestId,
          resourceId: request.resourceId, status: "joined", role: "member", bound: false,
        }));
      }
      stream.close();
    }
  });
  try {
    await world.peers.nancy.apps.register({ id: "wall", name: "our wall", description: "kept" });
    expect(await world.peers.nancy.invites.redeem(input)).toMatchObject({ status: "joined", role: "member" });
    expect(await world.peers.nancy.apps.list()).toMatchObject({
      ok: true, value: [{ id: "wall", name: "our wall", description: "kept" }],
    });
  } finally {
    stop();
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
