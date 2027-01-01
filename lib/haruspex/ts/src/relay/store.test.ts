import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { describe, expect, it, vi } from "vitest";

import { fromBase64url } from "../identity/foundation/base64url.js";
import type { PeerKey } from "../identity/index.js";
import { ed25519Signer } from "../identity/ed25519.js";
import { verifySignature } from "../identity/index.js";
import { relayKind } from "../seal/kinds.js";
import type { UnixMillis } from "../social/core/primitives.js";
import { classPolicy, hubPolicy, relayClass, type RelayHubPolicy } from "./hub.js";
import { forgetProofBytes, putProofBytes, relayHeaderAad, relayItemId, retractProofBytes } from "./id.js";
import { createIndexedDbRelayStore } from "./idb.js";
import { createMemoryRelayStore } from "./memory.js";
import {
  DEFAULT_RELAY_POLICY, type RelayItem, type RelayLocator, type RelayPolicy, type RelayPutResult, type RelayStore,
  type RelayTarget,
} from "./ports.js";

interface FixtureItem {
  readonly kind?: string;
  readonly suite?: string;
  readonly slot?: string;
  readonly payload: string;
  readonly padTo?: number;
  readonly target: string;
  readonly from?: string;
  readonly handedBy: string;
  readonly chargedTo?: string;
  readonly expiresAt: number;
  readonly receivedAt: number;
}

type Expected = readonly Record<string, unknown>[];

type Step =
  | { readonly put: FixtureItem; readonly expect: RelayPutResult }
  | { readonly bindAndPut: FixtureItem; readonly proof: { readonly writePub?: string; readonly seq: number };
    readonly expect: RelayPutResult }
  | { readonly forTarget: string; readonly limit: number; readonly expect: Expected }
  | { readonly ofKinds: readonly string[]; readonly limit: number; readonly expect: Expected }
  | { readonly get: string; readonly ids: readonly string[]; readonly expect: Expected }
  | { readonly list: string; readonly after?: string; readonly limit: number; readonly expect: Expected }
  | { readonly remove: readonly string[]; readonly target?: string }
  | { readonly retract: readonly string[]; readonly handedBy: string; readonly expect: number }
  | { readonly purge: string; readonly handedBy?: string; readonly expect: number }
  | { readonly forget: string; readonly kinds: readonly string[]; readonly expect: number }
  | { readonly forgotten: string; readonly expect: boolean }
  | { readonly slot: string; readonly kind: string;
    readonly expect: { readonly writePub: string; readonly seq: number; readonly updatedAt: number } | null }
  | { readonly expire: number; readonly expect: number };

interface Fixture {
  readonly defaultPolicy?: unknown;
  readonly peers: Record<string, RelayTarget>;
  readonly itemIds?: readonly { readonly kind: string; readonly payloadHex: string; readonly id: string }[];
  readonly cases: readonly {
    readonly name: string; readonly policy: object; readonly hub?: Partial<RelayHubPolicy>; readonly class?: string;
    readonly steps: readonly Step[];
  }[];
}

const readFixture = (path: string) =>
  JSON.parse(readFileSync(new URL(`../../../rust/fixtures/relay/${path}`, import.meta.url), "utf8")) as Fixture;
const fixture = readFixture("caps.json");
const fixtures: readonly [string, Fixture][] = [
  ["caps.json", fixture], ["v2/store.json", readFixture("v2/store.json")], ["backup/store.json", readFixture("backup/store.json")],
];
const DEFAULT_KIND = "haruspex:friend-request";
const payloadBytes = ({ payload, padTo = 0 }: FixtureItem) => utf8ToBytes(payload.padEnd(padTo, "."));

function relayItem(item: FixtureItem, peers: Record<string, RelayTarget> = fixture.peers): RelayItem {
  const kind = item.kind ?? DEFAULT_KIND;
  const payload = payloadBytes(item);
  return {
    id: relayItemId(kind, payload),
    kind,
    target: peers[item.target]!,
    from: peers[item.from ?? "carol"] as PeerKey,
    payload,
    expiresAt: item.expiresAt as UnixMillis,
    handedBy: peers[item.handedBy] as PeerKey,
    receivedAt: item.receivedAt as UnixMillis,
    suite: item.suite ?? "none",
    ...(item.slot !== undefined && { slot: item.slot }),
    ...(item.chargedTo !== undefined && { chargedTo: peers[item.chargedTo] as PeerKey }),
  };
}

let databases = 0;
const adapters: readonly [string, () => RelayStore][] = [
  ["memory", createMemoryRelayStore],
  ["idb", () => createIndexedDbRelayStore(`relay-test-${databases++}`)],
];

describe("relay item id", () => {
  it.each(fixture.itemIds!)("$kind $payloadHex", ({ kind, payloadHex, id }) => {
    expect(relayItemId(kind, hexToBytes(payloadHex))).toBe(id);
  });

  it("matches the fixture's default policy", () => {
    const { holdFor: _holdFor, ...caps } = fixture.defaultPolicy as Record<string, unknown>;
    expect(DEFAULT_RELAY_POLICY).toEqual(caps);
  });
});

interface ProofCase {
  readonly name: string; readonly op: "put" | "retract"; readonly seed: string; readonly writePub: string;
  readonly relay: string; readonly suite?: string; readonly kind?: string; readonly target: string;
  readonly slot?: string; readonly payload?: string; readonly seq: number; readonly bind?: boolean;
  readonly bytes: string; readonly sig: string;
}

const proofCases = (JSON.parse(readFileSync(
  new URL("../../../rust/fixtures/relay/backup/proofs.json", import.meta.url), "utf8",
)) as { readonly cases: readonly ProofCase[] }).cases;

describe("backup write-key proofs", () => {
  it.each(proofCases)("$name", async (vector) => {
    const bytes = vector.op === "put"
      ? putProofBytes({
        relay: vector.relay,
        headerAad: relayHeaderAad({ suite: vector.suite!, kind: vector.kind!, target: vector.target, slot: vector.slot }),
        payload: fromBase64url(vector.payload!)!,
        seq: vector.seq,
        ...(vector.bind === true && { writePub: vector.writePub }),
      })
      : retractProofBytes({ relay: vector.relay, locator: vector.target, seq: vector.seq });
    expect(new TextDecoder().decode(bytes)).toBe(vector.bytes);
    const signer = ed25519Signer(hexToBytes(vector.seed));
    expect(signer.key).toBe(vector.writePub);
    expect(await signer.sign(bytes)).toEqual({ suite: "ed25519-v1", value: vector.sig });
    expect(verifySignature(vector.writePub as PeerKey, bytes, { suite: "ed25519-v1", value: vector.sig })).toBe(true);
  });
});

describe("relay-forget proof", () => {
  it("matches the shared bytes and signature", async () => {
    const vector = JSON.parse(readFileSync(new URL("../../../rust/fixtures/relay/v2/forget.json", import.meta.url), "utf8"));
    const signer = ed25519Signer(hexToBytes(vector.seed));
    expect(signer.key).toBe(vector.device);
    const bytes = forgetProofBytes({ relay: vector.relay, device: vector.device });
    expect(new TextDecoder().decode(bytes)).toBe(vector.bytes);
    expect(await signer.sign(bytes)).toEqual({ suite: "ed25519-v1", value: vector.sig });
  });
});

/** the case's store policy: a `hub` case holds the backup row under the named class, or the row alone. */
function storePolicy(overrides: object, hub?: Partial<RelayHubPolicy>, name?: string): RelayPolicy {
  const policy = { ...DEFAULT_RELAY_POLICY, ...overrides };
  if (hub === undefined) return policy;
  const resolved = hubPolicy({ policy: hub });
  const rule = name === undefined ? undefined : relayClass(resolved, name);
  if (name !== undefined && rule === undefined) throw new Error(`no class ${name}`);
  return classPolicy(resolved, policy, relayKind("haruspex:backup")!, rule);
}

async function runCase(store: RelayStore, { peers }: Fixture, policy: RelayPolicy, steps: readonly Step[]) {
  const name = new Map(Object.entries(peers).map(([name, key]) => [key, name]));
  const peer = (name: string) => peers[name] as PeerKey;
  // payload names to the id of the latest put with that text, and the targets put to.
  const ids = new Map<string, string>();
  const targets = new Set<RelayTarget>();
  const idOf = (payload: string) => ids.get(payload) ?? relayItemId(DEFAULT_KIND, utf8ToBytes(payload));
  const record = (put: FixtureItem) => {
    const item = relayItem(put, peers);
    ids.set(put.payload, item.id);
    targets.add(item.target);
    return item;
  };
  // the item in fixture terms, for comparing against the fields an expected entry names.
  const described = (item: RelayItem): Record<string, unknown> => ({
    payload: new TextDecoder().decode(item.payload).replace(/\.+$/, ""),
    kind: item.kind,
    suite: item.suite,
    slot: item.slot ?? null,
    target: name.get(item.target),
    from: name.get(item.from),
    handedBy: name.get(item.handedBy),
    chargedTo: item.chargedTo === undefined ? null : name.get(item.chargedTo),
    expiresAt: item.expiresAt,
    receivedAt: item.receivedAt,
  });
  const compare = (held: readonly RelayItem[], expected: Expected, at: string) =>
    expect(held.map((item, i) => Object.fromEntries(
      Object.keys(expected[i] ?? {}).map((key) => [key, described(item)[key]]),
    )), at).toEqual(expected);

  for (const [index, step] of steps.entries()) {
    const at = `step ${index}`;
    if ("put" in step) {
      expect(await store.put(record(step.put), policy), at).toEqual(step.expect);
    } else if ("bindAndPut" in step) {
      const { writePub, seq } = step.proof;
      const proof = { seq, ...(writePub !== undefined && { writePub: peer(writePub) }) };
      expect(await store.bindAndPut(record(step.bindAndPut), proof, policy), at).toEqual(step.expect);
    } else if ("forTarget" in step) {
      compare(await store.forTarget(peers[step.forTarget]!, step.limit), step.expect, at);
    } else if ("ofKinds" in step) {
      compare(await store.ofKinds(step.ofKinds, step.limit), step.expect, at);
    } else if ("get" in step) {
      compare(await store.get(peers[step.get]!, step.ids.map(idOf)), step.expect, at);
    } else if ("list" in step) {
      const after = step.after === undefined ? undefined : idOf(step.after);
      compare(await store.list(peers[step.list]!, after, step.limit), step.expect, at);
    } else if ("remove" in step) {
      for (const target of step.target === undefined ? targets : [peers[step.target]!]) {
        await store.remove(target, step.remove.map(idOf));
      }
    } else if ("retract" in step) {
      expect(await store.retract(peer(step.handedBy), step.retract.map(idOf)), at).toBe(step.expect);
    } else if ("purge" in step) {
      const scope = { target: peers[step.purge]!, ...(step.handedBy !== undefined && { handedBy: peer(step.handedBy) }) };
      expect(await store.purge(scope), at).toBe(step.expect);
    } else if ("forget" in step) {
      expect(await store.forget(peer(step.forget), step.kinds), at).toBe(step.expect);
    } else if ("forgotten" in step) {
      expect(await store.forgotten(peer(step.forgotten)), at).toBe(step.expect);
    } else if ("slot" in step) {
      const locator = peers[step.slot] as RelayLocator;
      const expected = step.expect && {
        kind: step.kind, locator, writePub: peer(step.expect.writePub), seq: step.expect.seq,
        updatedAt: step.expect.updatedAt,
      };
      expect(await store.slot(step.kind, locator) ?? null, at).toEqual(expected);
    } else if ("expire" in step) {
      expect(await store.expire(step.expire as UnixMillis), at).toBe(step.expect);
    } else {
      throw new Error(`unknown fixture step: ${at}`);
    }
  }
}

describe.each(adapters)("%s relay store", (_, create) => {
  describe.each(fixtures)("%s", (_, shared) => {
    it.each(shared.cases)("$name", ({ policy, hub, class: name, steps }) =>
      runCase(create(), shared, storePolicy(policy, hub, name), steps));
  });

  it("caps held request copies per app and depositing device", async () => {
    const store = create();
    const { carol: authority, p1: alice, p2: bob } = fixture.peers as Record<string, PeerKey>;
    const policy = { ...DEFAULT_RELAY_POLICY, maxItems: 1000, maxPerPeer: 1000, maxPerTarget: 1000, maxTtlMs: 1_000_000 };
    const put = (payload: string, from: PeerKey, app: string, expiresAt: number, now: number) => {
      const bytes = utf8ToBytes(payload);
      const item: RelayItem = {
        id: relayItemId("haruspex:admission", bytes), kind: "haruspex:admission", target: authority!, from, payload: bytes,
        expiresAt: expiresAt as UnixMillis, handedBy: from, receivedAt: now as UnixMillis, suite: "none",
      };
      return store.putAdmission(item, policy, app, from);
    };
    const refused = (reason: string) => ({ kind: "refused", reason });
    expect(await put("short", alice!, "wall", 2000, 1000)).toEqual({ kind: "stored" });
    for (const at of [1, 2, 3]) expect(await put(`a${at}`, alice!, "wall", 900_000, 1000)).toEqual({ kind: "stored" });
    expect(await put("a1", alice!, "wall", 900_000, 1000)).toEqual({ kind: "duplicate" });
    expect(await put("a1", bob!, "wall", 900_000, 1000)).toEqual(refused("bad_proof"));
    expect(await put("a4", alice!, "wall", 900_000, 1000)).toEqual(refused("too_many_from_peer"));
    expect(await put("a4", alice!, "door", 900_000, 1000)).toEqual({ kind: "stored" });
    // the short-lived copy has expired: it no longer counts.
    expect(await put("a5", alice!, "wall", 900_000, 3000)).toEqual({ kind: "stored" });
    for (let at = 0; at < 196; at++) {
      expect(await put(`b${at}`, `ed25519-v1:other-${at}` as PeerKey, "wall", 900_000, 3000), `copy ${at}`)
        .toEqual({ kind: "stored" });
    }
    expect(await put("full", bob!, "wall", 900_000, 3000)).toEqual(refused("too_many_for_target"));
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

  it("atomically consumes retract sequences and retains the binding until expiry", async () => {
    const store = create();
    const peers = fixtures[1][1].peers;
    const locator = peers.l1 as RelayLocator;
    const key = peers.w1 as PeerKey;
    const other = peers.w2 as PeerKey;
    const item = (payload: string, receivedAt: number) => relayItem({
      kind: "haruspex:backup", slot: "latest", payload, target: "l1", handedBy: "p1",
      expiresAt: 100_000, receivedAt,
    }, peers);
    const policy = { ...DEFAULT_RELAY_POLICY, maxTtlMs: 5000 };
    const first = item("initial", 1000);
    expect(await store.bindAndPut(first, { writePub: key, seq: 1 }, policy)).toEqual({ kind: "stored" });
    expect(await store.retractSlot(first.kind, locator, "latest", other, 2, 1001 as UnixMillis)).toBe(0);
    expect(await store.slot(first.kind, locator)).toMatchObject({ writePub: key, seq: 1 });
    expect(await store.forTarget(locator, 10)).toHaveLength(1);
    const [put, removed] = await Promise.all([
      store.bindAndPut(item("replacement", 1001), { seq: 2 }, policy),
      store.retractSlot(first.kind, locator, "latest", key, 3, 1001 as UnixMillis),
    ]);
    expect([{ kind: "stored" }, { kind: "refused", reason: "slot_conflict" }]).toContainEqual(put);
    expect(removed).toBe(1);
    expect(await store.forTarget(locator, 10)).toEqual([]);
    expect(await store.slot(first.kind, locator)).toMatchObject({ writePub: key, seq: 3 });
    expect(await store.retractSlot(first.kind, locator, "latest", key, 4, 1002 as UnixMillis)).toBe(0);
    expect(await store.slot(first.kind, locator)).toMatchObject({ writePub: key, seq: 4 });
    expect(await store.bindAndPut(first, { writePub: key, seq: 1 }, policy))
      .toEqual({ kind: "refused", reason: "slot_conflict" });
    expect(await store.retractSlot(first.kind, locator, "latest", key, 4, 1002 as UnixMillis)).toBe(0);
    expect(await store.expire(6000 as UnixMillis)).toBe(0);
    // a winning replacement extends the deadline by one millisecond.
    await store.expire(6001 as UnixMillis);
    expect(await store.slot(first.kind, locator)).toBeUndefined();
    expect(await store.bindAndPut(item("new-key", 6001), { writePub: other, seq: 1 }, policy))
      .toEqual({ kind: "stored" });
    expect(await store.retractSlot(first.kind, locator, "latest", key, 4, 6002 as UnixMillis)).toBe(0);
    expect(await store.slot(first.kind, locator)).toMatchObject({ writePub: other, seq: 1 });
    const [later, retract] = await Promise.all([
      store.bindAndPut(item("later", 6002), { seq: 3 }, policy),
      store.retractSlot(first.kind, locator, "latest", other, 2, 6002 as UnixMillis),
    ]);
    expect(later).toEqual({ kind: "stored" });
    expect([0, 1]).toContain(retract);
    expect(await store.slot(first.kind, locator)).toMatchObject({ writePub: other, seq: 3 });
    expect((await store.forTarget(locator, 10)).map(({ id }) => id)).toEqual([item("later", 6002).id]);
  });
});

describe("idb relay store", () => {
  it("serializes a put and retract across separate connections", async () => {
    const peers = fixtures[1][1].peers;
    const first = createIndexedDbRelayStore("relay-concurrent");
    const second = createIndexedDbRelayStore("relay-concurrent");
    const item = (payload: string) => relayItem({
      kind: "haruspex:backup", slot: "latest", payload, target: "l1", handedBy: "p1",
      expiresAt: 10000, receivedAt: 1000,
    }, peers);
    const locator = peers.l1 as RelayLocator;
    const key = peers.w1 as PeerKey;
    expect(await first.bindAndPut(item("old"), { writePub: key, seq: 1 }, DEFAULT_RELAY_POLICY))
      .toEqual({ kind: "stored" });
    const [put, removed] = await Promise.all([
      first.bindAndPut(item("new"), { seq: 2 }, DEFAULT_RELAY_POLICY),
      second.retractSlot("haruspex:backup", locator, "latest", key, 3, 1000 as UnixMillis),
    ]);
    expect([{ kind: "stored" }, { kind: "refused", reason: "slot_conflict" }]).toContainEqual(put);
    expect(removed).toBe(1);
    expect(await first.forTarget(locator, 10)).toEqual([]);
    expect(await second.slot("haruspex:backup", locator)).toMatchObject({ writePub: key, seq: 3 });
  });

  it("keeps items across a reopen", async () => {
    const item = relayItem({ payload: "kept", target: "bob", handedBy: "p1", expiresAt: 10_000, receivedAt: 1000 });
    await createIndexedDbRelayStore("relay-reopen").put(item, DEFAULT_RELAY_POLICY);
    expect(await createIndexedDbRelayStore("relay-reopen").forTarget(item.target, 10)).toEqual([item]);
  });

  it("keeps version 1 items across the upgrade to version 3", async () => {
    const { suite: _, ...v1 } = relayItem({ payload: "v1", target: "bob", handedBy: "p1", expiresAt: 10_000, receivedAt: 1000 });
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open("relay-upgrade", 1);
      req.onupgradeneeded = () => {
        const items = req.result.createObjectStore("relay_items", { keyPath: "id" });
        items.createIndex("target", ["target", "receivedAt", "id"]);
        items.createIndex("handedBy", "handedBy");
        items.createIndex("expiresAt", "expiresAt");
        items.add(v1);
      };
      req.onsuccess = () => {
        req.result.close();
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
    const store = createIndexedDbRelayStore("relay-upgrade");
    expect(await store.forTarget(v1.target, 10)).toEqual([{ ...v1, suite: "none" }]);
    expect(await store.retract(v1.handedBy, [v1.id])).toBe(1);
  });

  it("migrates version 2 bindings and persists retract tombstones across reopen", async () => {
    const peers = fixtures[1][1].peers;
    const item = relayItem({
      kind: "haruspex:backup", slot: "latest", payload: "v2", target: "l1", handedBy: "p1",
      expiresAt: 9000, receivedAt: 1000,
    }, peers);
    const locator = item.target as RelayLocator;
    const key = peers.w1 as PeerKey;
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open("relay-upgrade-v2", 2);
      req.onupgradeneeded = () => {
        const items = req.result.createObjectStore("relay_items", { keyPath: ["target", "id"] });
        items.createIndex("target", ["target", "receivedAt", "id"]);
        items.createIndex("handedBy", "handedBy");
        items.createIndex("expiresAt", "expiresAt");
        items.add(item);
        const slots = req.result.createObjectStore("relay_slots", { keyPath: ["kind", "locator"] });
        slots.add({ kind: item.kind, locator, writePub: key, seq: 1, updatedAt: item.receivedAt });
        slots.add({ kind: item.kind, locator: peers.l2, writePub: key, seq: 1, updatedAt: item.receivedAt });
      };
      req.onsuccess = () => { req.result.close(); resolve(); };
      req.onerror = () => reject(req.error);
    });
    const open = indexedDB.open.bind(indexedDB);
    let connection: IDBDatabase | undefined;
    const spy = vi.spyOn(indexedDB, "open").mockImplementation((name, version) => {
      const req = open(name, version);
      req.addEventListener("success", () => { connection = req.result; });
      return req;
    });
    const store = createIndexedDbRelayStore("relay-upgrade-v2");
    try {
      expect(await store.slot(item.kind, locator)).toMatchObject({ writePub: key, seq: 1 });
      expect(await store.retractSlot(item.kind, locator, "latest", key, 2, 2000 as UnixMillis)).toBe(1);
      expect(connection).toBeDefined();
      connection!.close();
    } finally {
      spy.mockRestore();
    }
    const reopened = createIndexedDbRelayStore("relay-upgrade-v2");
    expect(await reopened.forTarget(locator, 10)).toEqual([]);
    expect(await reopened.slot(item.kind, locator)).toMatchObject({ writePub: key, seq: 2 });
    expect(await reopened.bindAndPut(item, { writePub: key, seq: 1 }, DEFAULT_RELAY_POLICY))
      .toEqual({ kind: "refused", reason: "slot_conflict" });
    expect(await reopened.expire(8999 as UnixMillis)).toBe(0);
    expect(await reopened.slot(item.kind, peers.l2 as RelayLocator)).toBeUndefined();
    expect(await reopened.slot(item.kind, locator)).toBeDefined();
    expect(await reopened.expire(9000 as UnixMillis)).toBe(0);
    expect(await reopened.slot(item.kind, locator)).toBeUndefined();
  });
});
