// the signed intent beside a direct app knock: fixed once at creation, resent unchanged, and kept
// as one outcome per request id by the host.

import { expect, it } from "vitest";
import { createMemoryDeviceOpStore } from "../../devices/memory.js";
import { createGenesis } from "../../devices/statement.js";
import { createMemoryKnockStore } from "../../knock/memory.js";
import { ADMISSION_EXT_KEY } from "../../relay/admission/request.js";
import { CarriedSchema } from "../../relay/admission/schema.js";
import { REQUEST_PROFILE_KEY } from "../../social/profile/contact-profile.js";
import { cast, castSigner } from "../../testing/peer/cast.js";
import { buildAddressWorld } from "../../testing/peer/world.js";
import { signIntent, STORED_CARD, STORED_INTENT, storedRequest } from "./admission.js";
import { decodeWire, encodeWire } from "./relay/session.js";

it("signs an app knock once and the host keeps one request per id", async () => {
  const ops = createMemoryDeviceOpStore();
  for (const name of ["nancy", "sluggo"] as const) await ops.put(cast[name].key, [await createGenesis(castSigner(name))]);
  const hostKnocks = createMemoryKnockStore();
  const ownKnocks = createMemoryKnockStore();
  const world = buildAddressWorld(["nancy", "sluggo"], undefined, {
    sluggo: { resourcePolicies: { wall: { v: 1, knock: "anyone", memberInvites: false } } },
  }, name => ({ devices: { identity: cast[name].key, ops }, knockStore: name === "sluggo" ? hostKnocks : ownKnocks }));
  const { peers: { nancy, sluggo }, network, clock } = world;
  const signer = castSigner("nancy");
  const scope = { kind: "resource", resourceId: "wall", requestedRole: "member" } as const;
  // the host's answer to one raw knock: an acknowledgement, or silence.
  async function ask(knockId: string, message: string, ext: Record<string, unknown>, at: object = scope) {
    const dial = await network.transportFor(nancy.key).dial(sluggo.key);
    if (!dial.ok) throw new Error(dial.error.kind);
    try {
      await dial.stream.send(encodeWire({
        type: "knock-request", v: 1, nodeId: nancy.key, app: "wall", scope: at, knockId, message, ext,
      } as Parameters<typeof encodeWire>[0]));
      for await (const frame of dial.stream.frames()) return decodeWire(frame)?.type;
      return "silent";
    } finally {
      dial.stream.close();
    }
  }
  const signed = async (id: string, message: string, at: number = clock.now(), role?: "member") => ({
    [ADMISSION_EXT_KEY]: await signIntent(nancy.key, signer, at, {
      id, authority: sluggo.key, app: "wall", op: "knock", ...(role && { role }), message,
    }),
  });
  // one pending knock per scope, so each case below asks for a different role.
  const bare = { kind: "resource", resourceId: "wall" };
  try {
    expect(await nancy.profile.update({ name: "nancy" })).toEqual({ ok: true });
    const sent = await nancy.access.knockForApp("wall", sluggo.key, scope, "let me in");
    if (!sent.ok) throw new Error(sent.detail);
    const row = await ownKnocks.getKnock(sent.value);
    const carried = CarriedSchema.parse(row?.metadata?.[STORED_INTENT]);
    expect(carried.intent).toMatchObject({ id: sent.value, op: "knock", role: "member", app: "wall",
      authority: sluggo.key, applicant: nancy.key, device: signer.key });
    expect(row?.metadata).toHaveProperty(STORED_CARD);
    expect(await hostKnocks.getKnock(sent.value)).toMatchObject({ status: "pending", message: "let me in" });
    for (const decision of ["accept", "deny", "ignore"] as const) {
      expect(await sluggo.access.respondToKnock(sent.value, decision)).toMatchObject({ ok: false, reason: "not_found" });
      expect(await hostKnocks.getKnock(sent.value)).toMatchObject({ status: "pending" });
    }

    // the stored copy is resent unchanged; a re-signed copy of the same id is a changed request.
    const stored = storedRequest(signer.key, clock.now(), row?.metadata);
    expect(await ask(sent.value, "let me in", stored ?? {})).toBe("knock-ack");
    expect(await ask(sent.value, "let me in", {
      ...(stored?.[REQUEST_PROFILE_KEY] !== undefined && { [REQUEST_PROFILE_KEY]: stored[REQUEST_PROFILE_KEY] }),
      ...await signed(sent.value, "let me in", clock.now() + 1, "member"),
    })).toBe("silent");

    // an intent naming another request, or text it does not commit to, is never stored.
    expect(await ask("other", "hello", await signed("another", "hello"), bare)).toBe("silent");
    expect(await ask("other", "changed", await signed("other", "hello"), bare)).toBe("silent");
    expect(await ask("other", "hello", await signed("other", "hello", clock.now(), "member"), bare)).toBe("silent");
    expect(await hostKnocks.getKnock("other")).toBeNull();
    expect(await ask("other", "hello", await signed("other", "hello"), bare)).toBe("knock-ack");
    // a knock without an intent keeps the older direct path.
    expect(await ask("plain", "hello", {}, { ...bare, requestedRole: "viewer" })).toBe("knock-ack");
    expect(await hostKnocks.getKnock("plain")).toMatchObject({ status: "pending" });
    // another device's stored intent, or a passed deadline, falls back to the plain card.
    expect(storedRequest(cast.rollo.key, clock.now(), row?.metadata)).toBeUndefined();
    expect(storedRequest(signer.key, carried.intent.deadlineMs, row?.metadata)).toBeUndefined();
  } finally {
    await Promise.all([nancy.close(), sluggo.close()]);
  }
});
