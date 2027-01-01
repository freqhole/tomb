import { readFileSync } from "node:fs";

import { hexToBytes } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";

import { ed25519Signer } from "../../../identity/ed25519.js";
import type { PeerKey } from "../../../identity/index.js";
import { decodeFriendzMessage } from "../../../protocol/codec.js";
import type { CoreMessage } from "../../../protocol/messages.js";
import { MAX_RELAY_PAYLOAD_BYTES } from "../../../relay/messages.js";
import { statementBytes } from "../../../social/request/origin.js";
import { ticketCount } from "../../../social/request/tickets.js";
import { bindingFor } from "../proof.js";
import { friendKind, friendPayload, readFriendPayload } from "./payload.js";

interface Fixture {
  now: number;
  keys: Record<string, { seed: string; peer_key: string }>;
  cases: {
    name: string; signer: string; to: string; message: Record<string, unknown>; tickets: unknown[]; statement: string;
  }[];
}

const fixture = JSON.parse(readFileSync(
  new URL("../../../../../rust/fixtures/protocol/seal-tickets/friend-tickets.json", import.meta.url),
  "utf8",
)) as Fixture;

const decoder = new TextDecoder();

function core(raw: unknown): CoreMessage {
  const decoded = decodeFriendzMessage(raw);
  if (decoded.kind !== "core") throw new Error("expected a core message");
  return decoded.message;
}

describe("seal tickets outside the signed friend statement", () => {
  it("a statement and its signature are byte-identical with and without tickets", async () => {
    for (const test of fixture.cases) {
      const signer = ed25519Signer(hexToBytes(fixture.keys[test.signer]!.seed));
      const to = fixture.keys[test.to]!.peer_key as PeerKey;
      const plain = core(test.message);
      const carried = core({ ...test.message, tickets: test.tickets });
      expect((carried as { tickets?: unknown }).tickets, test.name).toEqual(test.tickets);
      const binding = bindingFor(signer.key, to, plain, fixture.now)!;
      const carriedBinding = bindingFor(signer.key, to, carried, fixture.now)!;
      const bytes = statementBytes(binding);
      expect(statementBytes(carriedBinding), test.name).toEqual(bytes);
      expect(decoder.decode(bytes), test.name).toBe(test.statement);
      const signature = await signer.sign(bytes);
      expect(await signer.sign(statementBytes(carriedBinding)), test.name).toEqual(signature);

      const read = (payload: Uint8Array) => readFriendPayload(friendKind(binding), payload, signer.key, to)!;
      const old = read(friendPayload(binding, signature));
      const withTickets = read(friendPayload(binding, signature, undefined, test.tickets));
      expect(withTickets.binding, test.name).toEqual(old.binding);
      expect(old.tickets, test.name).toBeUndefined();
      expect(withTickets.tickets, test.name).toEqual(test.tickets);
    }
  });

  it("relayed tickets are trimmed to the payload cap", async () => {
    const test = fixture.cases[0]!;
    const signer = ed25519Signer(hexToBytes(fixture.keys.requester!.seed));
    const to = fixture.keys.resolver!.peer_key as PeerKey;
    const binding = bindingFor(signer.key, to, core(test.message), fixture.now)!;
    const bundles = Array.from({ length: 5 }, (_, device) => ({
      device: `d${device}`,
      identity: "alice",
      tickets: Array.from({ length: 5 }, () => ({ bytes: "A".repeat(3632), kind: "normal", suite: "mls-pq-1" })),
      v: 1,
    }));
    const payload = friendPayload(binding, await signer.sign(statementBytes(binding)), undefined, bundles);
    expect(payload.length).toBeLessThanOrEqual(MAX_RELAY_PAYLOAD_BYTES);
    const read = readFriendPayload(friendKind(binding), payload, signer.key, to)!;
    const count = ticketCount(read.tickets as unknown[]);
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThan(25);
  });
});
