import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import type { PeerKey } from "../../../identity/index.js";
import { encode, id, pairThread, parse } from "./content.js";

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../../../../rust/fixtures/chat/${name}`, import.meta.url), "utf8"));

interface IdVectors {
  ids: { sender: PeerKey; nonce: string; id: string }[];
  pairs: { a: PeerKey; b: PeerKey; pairThread: string }[];
}

interface ContentCase {
  name: string;
  sender: PeerKey;
  body: Record<string, unknown>;
  repeat?: { path: string; count: number };
  expect: unknown;
}

test("chat ids and pair threads match the shared vectors", () => {
  const vectors = fixture("ids.json") as IdVectors;
  for (const vector of vectors.ids) expect(id(vector.sender, vector.nonce)).toBe(vector.id);
  for (const vector of vectors.pairs) expect(pairThread(vector.a, vector.b)).toBe(vector.pairThread);
});

test("chat content parses as the shared vectors expect", () => {
  for (const { name, sender, body, repeat, expect: expected } of fixture("content.json") as ContentCase[]) {
    if (repeat) {
      const path = repeat.path.split("/").slice(1);
      const parent = path.slice(0, -1).reduce<Record<string, unknown>>((at, key) => at[key] as Record<string, unknown>, body);
      const last = path.at(-1)!;
      parent[last] = (parent[last] as string).repeat(repeat.count);
    }
    const parsed = parse(new TextEncoder().encode(JSON.stringify(body)), 4_000);
    if (parsed.type !== "known") {
      expect(parsed.type, name).toBe(expected);
      continue;
    }
    const encoded = JSON.parse(new TextDecoder().decode(encode(parsed.content))) as Record<string, unknown>;
    expect(encoded.ext, name).toEqual(body.ext);
    expect({ id: id(sender, parsed.content.nonce), kind: encoded.kind }, name).toEqual(expected);
  }
});
