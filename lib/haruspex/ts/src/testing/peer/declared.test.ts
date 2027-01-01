import { describe, expect, it } from "vitest";

import { signed } from "../../peer/core/proof.js";
import type { Stream, Transport } from "../../transport/ports.js";
import { cast, castSigner } from "./cast.js";
import { expectDeclaredNotices, previousPeers } from "./declared.js";
import { parseScenario } from "./scenario.js";

const policy = {
  onUnknown: "allow",
  rules: [{ agent: "skein", min: "1.0.0", deprecated: [{ from: "1.0.0", to: "1.3.0" }] }],
};

function scenario(peers: unknown) {
  return parseScenario({ name: "declared", cast: ["nancy", "sluggo"], policy, peers, steps: [] });
}

describe("declared peers", () => {
  it("rejects an agent that is not a name and a strict semver", () => {
    expect(() => scenario({ sluggo: { agent: { name: "skein", version: "1.2" } } })).toThrow();
  });

  it("strips the newer optional fields from a previous peer, signs what it sends, and leaves others alone", async () => {
    const sent: Record<string, unknown>[] = [];
    const stream: Stream = {
      send: async (frame) => { sent.push(JSON.parse(new TextDecoder().decode(frame)) as Record<string, unknown>); },
      frames: async function* () {},
      close: () => undefined,
    };
    const transport: Transport = {
      self: cast.sluggo.key,
      dial: async () => ({ ok: true, stream }),
      onStream: () => () => undefined,
    };
    const declared = scenario({ sluggo: { previous: true }, nancy: {} });
    const wrap = previousPeers(declared);
    const dialed = await wrap(transport, "sluggo").dial(cast.nancy.key);
    if (!dialed.ok) throw new Error("dial failed");
    const from = { fromNodeId: cast.sluggo.key, fromUsername: "sluggo" };
    const request = { type: "friend-request", v: 1, ...from, requestId: "r1", sentAt: 1, expiresAt: 2 };
    const outcome = { type: "friend-accept", v: 1, ...from, requestId: "r1", resolvedAt: 3, requestDeadline: 2 };
    const heartbeat = { type: "heartbeat", v: 1, nodeId: cast.sluggo.key, username: "sluggo" };
    for (const message of [request, outcome, heartbeat]) {
      await dialed.stream.send(new TextEncoder().encode(JSON.stringify(message)));
    }
    const strippedRequest = { type: "friend-request" as const, v: 1, ...from, requestId: "r1" };
    expect(sent[0]).toEqual(await signed(castSigner("sluggo"), cast.nancy.key, strippedRequest, 0));
    expect(sent[1]).not.toHaveProperty("resolvedAt");
    expect(sent[1]).not.toHaveProperty("requestDeadline");
    expect(sent[1]).toHaveProperty("signature");
    expect(sent[2]).toEqual(heartbeat);
    expect(wrap(transport, "nancy")).toBe(transport);
  });

  it("sends friend messages unsigned or with a deadline changed after signing", async () => {
    const sent: Record<string, unknown>[] = [];
    const transport: Transport = {
      self: cast.sluggo.key,
      dial: async () => ({
        ok: true,
        stream: {
          send: async (frame) => { sent.push(JSON.parse(new TextDecoder().decode(frame)) as Record<string, unknown>); },
          frames: async function* () {},
          close: () => undefined,
        },
      }),
      onStream: () => () => undefined,
    };
    const request = await signed(castSigner("sluggo"), cast.nancy.key, {
      type: "friend-request", v: 1, fromNodeId: cast.sluggo.key, fromUsername: "sluggo",
      requestId: "r1", sentAt: 1, expiresAt: 2,
    }, 0);
    const frame = new TextEncoder().encode(JSON.stringify(request));
    for (const sends of ["unsigned", "tampered-deadline"]) {
      const dialed = await previousPeers(scenario({ sluggo: { sends } }))(transport, "sluggo").dial(cast.nancy.key);
      if (!dialed.ok) throw new Error("dial failed");
      await dialed.stream.send(frame);
    }
    expect(sent[0]).not.toHaveProperty("signature");
    expect(sent[1]).toMatchObject({ expiresAt: 2 + 86_400_000, signature: (request as { signature: unknown }).signature });
  });

  it("fails when a peer's notice is not the declared one", () => {
    const agent = { name: "skein", version: "1.1.0" };
    expect(() => expectDeclaredNotices(scenario({ sluggo: { agent, notice: { kind: "deprecated" } } }))).not.toThrow();
    expect(() => expectDeclaredNotices(scenario({ sluggo: { agent, notice: { kind: "ok" } } }))).toThrow(/sluggo/);
  });
});
