import { describe, expect, it } from "vitest";

import type { Stream, Transport } from "../../transport/ports.js";
import { cast } from "../cast.js";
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

  it("strips the newer optional fields from a previous peer and leaves others alone", async () => {
    const sent: unknown[] = [];
    const stream: Stream = {
      send: async (frame) => { sent.push(JSON.parse(new TextDecoder().decode(frame))); },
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
    const request = { type: "friend-request", v: 1, requestId: "r1", sentAt: 1, expiresAt: 2 };
    const outcome = { type: "friend-accept", v: 1, requestId: "r1", resolvedAt: 3, requestDeadline: 2 };
    for (const message of [request, outcome, { type: "heartbeat", v: 1 }]) {
      await dialed.stream.send(new TextEncoder().encode(JSON.stringify(message)));
    }
    expect(sent).toEqual([
      { type: "friend-request", v: 1, requestId: "r1" },
      { type: "friend-accept", v: 1, requestId: "r1" },
      { type: "heartbeat", v: 1 },
    ]);
    expect(wrap(transport, "nancy")).toBe(transport);
  });

  it("fails when a peer's notice is not the declared one", () => {
    const agent = { name: "skein", version: "1.1.0" };
    expect(() => expectDeclaredNotices(scenario({ sluggo: { agent, notice: { kind: "deprecated" } } }))).not.toThrow();
    expect(() => expectDeclaredNotices(scenario({ sluggo: { agent, notice: { kind: "ok" } } }))).toThrow(/sluggo/);
  });
});
