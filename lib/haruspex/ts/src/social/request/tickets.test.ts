import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { checkTicketBundles, FRIEND_TICKETS_MAX_BYTES, inlineTickets } from "./tickets.js";
import { attachTickets, type WireBody } from "./wire.js";

interface Fixture {
  bundles: unknown[];
  inline: { name: string; current_suite: string | null; room: number; expect: Record<string, string[]> }[];
  check: {
    name: string; sender: string; proven: string[]; tickets: unknown; accepted: number[]; refused: unknown[];
  }[];
}

const fixture = JSON.parse(readFileSync(
  new URL("../../../../rust/fixtures/protocol/seal-tickets/messages.json", import.meta.url),
  "utf8",
)) as Fixture;

type Bundle = { device: string; tickets: { bytes: string }[] };

describe("seal ticket bundles on friend messages", () => {
  it("the inline rule matches the fixture", () => {
    expect(FRIEND_TICKETS_MAX_BYTES).toBe(16 * 1024);
    for (const test of fixture.inline) {
      const inlined = inlineTickets(fixture.bundles, test.current_suite, test.room) as Bundle[];
      const got = Object.fromEntries(inlined.map((bundle) => [bundle.device, bundle.tickets.map(({ bytes }) => bytes)]));
      expect(got, test.name).toEqual(test.expect);
      expect(new TextEncoder().encode(JSON.stringify(inlined)).length, test.name).toBeLessThanOrEqual(test.room);
    }
  });

  it("measures the exact UTF-8 byte boundary before inlining", () => {
    const bundle = { device: "d1", identity: "álîce", tickets: [{ bytes: "PN1", kind: "normal", suite: "mls-pq-1" }], v: 1 };
    const size = new TextEncoder().encode(JSON.stringify([bundle])).length;
    expect(inlineTickets([bundle], "mls-pq-1", size)).toEqual([bundle]);
    expect(inlineTickets([bundle], "mls-pq-1", size - 1)).toEqual([]);
  });

  it("the carrier check matches the fixture", () => {
    for (const test of fixture.check) {
      const checked = checkTicketBundles(test.tickets, test.sender, test.proven);
      expect(checked.accepted, test.name).toEqual(test.accepted.map((index) => (test.tickets as unknown[])[index]));
      expect(checked.refused, test.name).toEqual(test.refused);
    }
  });

  it("attaches what fits and counts what is left for the direct exchange", () => {
    const body: WireBody = { type: "friend-request", v: 1, fromNodeId: "node-abc123", fromUsername: "alice" };
    expect(attachTickets(body, fixture.bundles, "mls-pq-1")).toBe(0);
    expect((body.tickets as unknown[]).length).toBe(2);
    const big = [{ device: "d1", identity: "alice", tickets: Array.from({ length: 5 }, () => (
      { bytes: "A".repeat(3632), kind: "normal", suite: "mls-pq-1" }
    )), v: 1 }];
    const plain: WireBody = { type: "friend-accept" };
    expect(attachTickets(plain, big, "mls-pq-1")).toBe(1);
    expect(new TextEncoder().encode(JSON.stringify(plain.tickets)).length).toBeLessThanOrEqual(FRIEND_TICKETS_MAX_BYTES);
    const none: WireBody = { type: "friend-accept" };
    expect(attachTickets(none, [], "mls-pq-1")).toBe(0);
    expect("tickets" in none).toBe(false);
  });
});
