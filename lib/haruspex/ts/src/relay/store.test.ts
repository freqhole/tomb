import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";

import type { PeerKey } from "../identity/index.js";
import type { UnixMillis } from "../social/core/primitives.js";
import { relayItemId } from "./id.js";
import { createIndexedDbRelayStore } from "./idb.js";
import { createMemoryRelayStore } from "./memory.js";
import { DEFAULT_RELAY_POLICY, type RelayItem, type RelayPutResult, type RelayStore } from "./ports.js";

interface FixtureItem {
  readonly kind?: string;
  readonly payload: string;
  readonly padTo?: number;
  readonly target: string;
  readonly from?: string;
  readonly handedBy: string;
  readonly expiresAt: number;
  readonly receivedAt: number;
}

type Step =
  | { readonly put: FixtureItem; readonly expect: RelayPutResult }
  | { readonly forTarget: string; readonly limit: number; readonly expect: readonly Record<string, unknown>[] }
  | { readonly remove: readonly string[] }
  | { readonly expire: number; readonly expect: number };

const fixture = JSON.parse(readFileSync(
  new URL("../../../rust/fixtures/relay/caps.json", import.meta.url), "utf8",
)) as {
  readonly defaultPolicy: unknown;
  readonly peers: Record<string, PeerKey>;
  readonly itemIds: readonly { readonly kind: string; readonly payloadHex: string; readonly id: string }[];
  readonly cases: readonly { readonly name: string; readonly policy: object; readonly steps: readonly Step[] }[];
};
const DEFAULT_KIND = "haruspex:friend-request";
const peerName = new Map(Object.entries(fixture.peers).map(([name, key]) => [key, name]));
const payloadBytes = ({ payload, padTo = 0 }: FixtureItem) => utf8ToBytes(payload.padEnd(padTo, "."));

function relayItem(item: FixtureItem): RelayItem {
  const kind = item.kind ?? DEFAULT_KIND;
  const payload = payloadBytes(item);
  return {
    id: relayItemId(kind, payload),
    kind,
    target: fixture.peers[item.target]!,
    from: fixture.peers[item.from ?? "carol"]!,
    payload,
    expiresAt: item.expiresAt as UnixMillis,
    handedBy: fixture.peers[item.handedBy]!,
    receivedAt: item.receivedAt as UnixMillis,
  };
}

// the item in fixture terms, for comparing against the fields an expected entry names.
const described = (item: RelayItem): Record<string, unknown> => ({
  payload: new TextDecoder().decode(item.payload).replace(/\.+$/, ""),
  kind: item.kind,
  target: peerName.get(item.target),
  from: peerName.get(item.from),
  handedBy: peerName.get(item.handedBy),
  expiresAt: item.expiresAt,
  receivedAt: item.receivedAt,
});

let databases = 0;
const adapters: readonly [string, () => RelayStore][] = [
  ["memory", createMemoryRelayStore],
  ["idb", () => createIndexedDbRelayStore(`relay-test-${databases++}`)],
];

describe("relay item id", () => {
  it.each(fixture.itemIds)("$kind $payloadHex", ({ kind, payloadHex, id }) => {
    expect(relayItemId(kind, hexToBytes(payloadHex))).toBe(id);
  });

  it("matches the fixture's default policy", () => {
    expect(DEFAULT_RELAY_POLICY).toEqual(fixture.defaultPolicy);
  });
});

describe.each(adapters)("%s relay store", (_, create) => {
  it.each(fixture.cases)("$name", async ({ policy: overrides, steps }) => {
    const store = create();
    const policy = { ...DEFAULT_RELAY_POLICY, ...overrides };
    for (const [index, step] of steps.entries()) {
      const at = `step ${index}`;
      if ("put" in step) {
        expect(await store.put(relayItem(step.put), policy), at).toEqual(step.expect);
      } else if ("forTarget" in step) {
        const held = await store.forTarget(fixture.peers[step.forTarget]!, step.limit);
        expect(held.map((item, i) => Object.fromEntries(
          Object.keys(step.expect[i] ?? {}).map((key) => [key, described(item)[key]]),
        )), at).toEqual(step.expect);
      } else if ("remove" in step) {
        await store.remove(step.remove.map((payload) => relayItemId(DEFAULT_KIND, utf8ToBytes(payload))));
      } else {
        expect(await store.expire(step.expire as UnixMillis), at).toBe(step.expect);
      }
    }
  });

  it("applies the caps atomically under concurrent puts", async () => {
    const store = create();
    const policy = { ...DEFAULT_RELAY_POLICY, maxItems: 3 };
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => store.put(relayItem({
      payload: `item-${i}`, target: "alice", handedBy: "p1", expiresAt: 10_000, receivedAt: 1000,
    }), policy)));
    expect(results.filter(({ kind }) => kind === "stored")).toHaveLength(3);
    expect(await store.forTarget(fixture.peers.alice!, 10)).toHaveLength(3);
  });

  it("returns exactly the ids swept at the deadline, across targets", async () => {
    const store = create();
    const due = relayItem({ payload: "due", target: "alice", handedBy: "p1", expiresAt: 2000, receivedAt: 1000 });
    const past = relayItem({ payload: "past", target: "bob", handedBy: "p1", expiresAt: 1999, receivedAt: 1000 });
    const live = relayItem({ payload: "live", target: "alice", handedBy: "p1", expiresAt: 2001, receivedAt: 1000 });
    for (const item of [due, past, live]) expect(await store.put(item, DEFAULT_RELAY_POLICY)).toEqual({ kind: "stored" });
    expect(new Set(await store.expireIds!(due.expiresAt))).toEqual(new Set([due.id, past.id]));
    expect(await store.forTarget(due.target, 10)).toEqual([live]);
    expect(await store.forTarget(past.target, 10)).toEqual([]);
    expect(await store.expireIds!(due.expiresAt)).toEqual([]);
    expect(await store.expire(live.expiresAt)).toBe(1);
    expect(await store.expireIds!(live.expiresAt)).toEqual([]);
  });
});

describe("idb relay store", () => {
  it("keeps items across a reopen", async () => {
    const item = relayItem({ payload: "kept", target: "bob", handedBy: "p1", expiresAt: 10_000, receivedAt: 1000 });
    await createIndexedDbRelayStore("relay-reopen").put(item, DEFAULT_RELAY_POLICY);
    expect(await createIndexedDbRelayStore("relay-reopen").forTarget(item.target, 10)).toEqual([item]);
  });
});
