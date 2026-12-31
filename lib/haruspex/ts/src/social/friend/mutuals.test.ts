import { readFileSync } from "node:fs";

import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";

import { ed25519Signer } from "../../identity/ed25519.js";
import { fromBase64url } from "../../identity/foundation/base64url.js";
import type { PeerKey } from "../../identity/index.js";
import { verifySignature } from "../../identity/verify-signature.js";
import {
  answerItems, batches, createTicket, dummyTicket, DUMMY_TICKET_BYTES, lookupSet, MUTUALS_HOURLY_ITEMS,
  MUTUALS_MAX_PENDING, mutualsHandle, readTicket, spend, ticketSigningBytes, type MutualsPending,
} from "./mutuals.js";

const vector = JSON.parse(readFileSync(new URL("../../../../rust/fixtures/social/mutuals-ticket.json", import.meta.url), "utf8")) as {
  deviceSeedHex: string; device: PeerKey; requester: PeerKey; audience: PeerKey; mutualsKey: string; nonce: string;
  now: number; exp: number; handleHex: string; signingBytes: string; ticket: unknown;
  answers: { name: string; asker: PeerKey; now: number; known: boolean }[];
};
const key = fromBase64url(vector.mutualsKey)!;
const nonce = fromBase64url(vector.nonce)!;
const ticket = readTicket(vector.ticket)!;
const candidate = { identity: vector.requester, key, devices: [vector.device] };

describe("the mutuals ticket", () => {
  it("matches the shared vector", async () => {
    expect(bytesToHex(mutualsHandle(key, nonce))).toBe(vector.handleHex);
    expect(new TextDecoder().decode(ticketSigningBytes(vector.audience, vector.requester, vector.nonce, vector.exp)))
      .toBe(vector.signingBytes);
    const signer = ed25519Signer(hexToBytes(vector.deviceSeedHex));
    expect(signer.key).toBe(vector.device);
    expect(await createTicket({
      key, nonce, audience: vector.audience, requester: vector.requester, signer, now: vector.now, exp: vector.exp,
    })).toEqual(vector.ticket);
  });

  it.each(vector.answers)("answers $name", async ({ asker, now, known }) => {
    expect(await answerItems({ asker, items: [ticket], candidates: [candidate], now, verify: verifySignature }))
      .toEqual([known]);
  });

  it("caps exp at seven days", async () => {
    const signer = ed25519Signer(hexToBytes(vector.deviceSeedHex));
    const made = await createTicket({ key, nonce, audience: vector.audience, requester: vector.requester, signer, now: 0 });
    expect(made.exp).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it("knows nobody for a key no friend holds, a device that did not sign, or a dummy", async () => {
    const other = { ...candidate, key: new Uint8Array(32) };
    const stranger = { ...candidate, devices: [vector.audience] };
    const dummy = dummyTicket(new Uint8Array(DUMMY_TICKET_BYTES).fill(9), vector.now);
    expect(readTicket(dummy)).toEqual(dummy);
    const asker = vector.audience;
    expect(await answerItems({ asker, items: [ticket], candidates: [other], now: vector.now, verify: verifySignature })).toEqual([false]);
    expect(await answerItems({ asker, items: [ticket], candidates: [stranger], now: vector.now, verify: verifySignature })).toEqual([false]);
    expect(await answerItems({ asker, items: [dummy], candidates: [candidate], now: vector.now, verify: verifySignature })).toEqual([false]);
  });

  it("checks one signature for a miss, like a match", async () => {
    let checks = 0;
    const verify = (...args: Parameters<typeof verifySignature>) => {
      checks++;
      return verifySignature(...args);
    };
    await answerItems({ asker: vector.audience, items: [ticket, ticket], candidates: [{ ...candidate, key: new Uint8Array(32) }], now: vector.now, verify });
    expect(checks).toBe(2);
  });
});

describe("mutuals limits", () => {
  it("spends 16 items a query and allows 64 an hour", () => {
    let window;
    const allowed: boolean[] = [];
    for (let query = 0; query < 5; query++) {
      const spent = spend(window, 1000);
      allowed.push(spent.allowed);
      window = spent.window;
    }
    expect(allowed).toEqual([true, true, true, true, false]);
    expect(MUTUALS_HOURLY_ITEMS).toBe(64);
    expect(spend(window, 1000 + 60 * 60 * 1000).allowed).toBe(true);
  });

  it("looks up the newest unexpired ticket per requester, oldest first, at most 64", () => {
    const at = (id: string, from: string, receivedAt: number, exp = 10_000): MutualsPending =>
      ({ id, from: from as PeerKey, receivedAt, ticket: { ...ticket, exp } });
    expect(lookupSet([at("a", "x", 1), at("b", "x", 2), at("c", "y", 0), at("d", "z", 3, 100)], 100).map(({ id }) => id))
      .toEqual(["c", "b"]);
    const many = Array.from({ length: 70 }, (_, index) => at(`r${index}`, `p${index}`, index));
    expect(lookupSet(many, 0)).toHaveLength(MUTUALS_MAX_PENDING);
  });

  it("pads each query to 16 items at the given slots", () => {
    const requests = Array.from({ length: 17 }, (_, index): MutualsPending =>
      ({ id: `r${index}`, from: `p${index}` as PeerKey, receivedAt: index, ticket }));
    const dummy = dummyTicket(new Uint8Array(DUMMY_TICKET_BYTES), 0);
    const made = batches(requests, () => dummy, () => Array.from({ length: 16 }, (_, index) => 15 - index));
    expect(made.map(({ items }) => items.length)).toEqual([16, 16]);
    expect(made[0].requests[15]).toBe("r0");
    expect(made[1].requests.filter(Boolean)).toEqual(["r16"]);
    expect(made[1].items[15]).toBe(ticket);
    expect(made[1].items[0]).toBe(dummy);
  });
});
