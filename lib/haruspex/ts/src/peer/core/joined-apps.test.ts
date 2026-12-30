import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { buildWorld } from "../../testing/peer/world.js";
import { createLoopbackChannel } from "../../testing/peer/bridge-channel.js";
import { joinedAppSchema } from "../joined-apps/schema.js";
import { createRemotePeer } from "../remote.js";
import { decodeWire, encodeWire } from "./relay/session.js";

const fixture = joinedAppSchema.array().parse(JSON.parse(readFileSync(
  new URL("../../../../rust/fixtures/access/joined-apps.json", import.meta.url), "utf8",
)));

it("lists two authority-qualified joins after restart and removes only one", async () => {
  const { clock, network, peers: { nancy: bob } } = buildWorld(["nancy"]);
  const stops = fixture.map(({ authority }) => network.transportFor(authority).onStream(async (_, stream) => {
    try {
      for await (const frame of stream.frames()) {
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

it("projects joined apps from a bridge and sends the full membership key on removal", async () => {
  const call = vi.fn((request: { method: string }) => ({
    ok: true as const,
    value: request.method === "access_remove_joined_app" ? { ok: true } : {
      key: "33".repeat(32), name: "bob", edges: [], pendingRequests: [], outboundRequests: [], online: [],
      audience: "friends", reachability: "friends", findings: [],
      access: { knocksIn: [], knocksOut: [], consent: [], appGrants: [], joinedApps: fixture },
    },
  }));
  const bob = createRemotePeer(createLoopbackChannel(call));
  expect((await bob.snapshot()).access?.joinedApps).toEqual(fixture);
  const { authority, app } = fixture[0];
  await expect(bob.access.removeJoinedApp(authority, app)).resolves.toEqual({ ok: true });
  expect(call).toHaveBeenLastCalledWith({ method: "access_remove_joined_app", params: { authority, app } });
});
