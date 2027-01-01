import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import type { PeerKey } from "../../../identity/index.js";
import { encode, id, pairThread, parse } from "./content.js";
import { reaction, projectReactions, text, type ReactionRegister } from "./apply.js";
import { findMessage, loadMarks, pageMessages, putMessage, rememberQuote, resolveReplies } from "./records.js";
import { createMemorySocialStore } from "../../../social/store/memory.js";
import { peerCoreSnapshot } from "../ids.js";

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

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length === 0) return [[]];
  return items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)])
    .map((rest) => [item, ...rest]));
}

interface ApplyCase {
  name: string;
  target: string;
  start: ReactionRegister[];
  events: { sender: PeerKey; nonce: string; at: number; key: string; on: boolean; body: Record<string, unknown> }[];
  expect: { reactions: unknown; registers: ReactionRegister[]; reply: { to: string }; quotes: Record<string, string> };
}

test("reaction apply fixtures converge in every order with duplicates", () => {
  for (const item of (fixture("apply.json") as ApplyCase[]).filter(({ name }) => name.startsWith("react-"))) {
    for (const copies of [1, 2]) {
      const events = copies === 1 ? item.events : [...item.events, ...item.events];
      for (const order of permutations(events)) {
        const registers = [...item.start];
        for (const event of order) {
          const parsed = parse(new TextEncoder().encode(JSON.stringify({
            v: 2, kind: "react", to: item.target, nonce: event.nonce, at: event.at, key: event.key, on: event.on,
          })), 4000);
          if (parsed.type !== "known") throw new Error(`invalid fixture ${item.name}`);
          reaction(registers, event.sender, parsed.content);
        }
        registers.sort((a, b) => a.sender.localeCompare(b.sender) || a.key.localeCompare(b.key));
        expect(registers, item.name).toEqual(item.expect.registers);
        expect(projectReactions(registers), item.name).toEqual(item.expect.reactions);
      }
    }
  }
});

test("reaction keys sort by Unicode scalar value like Rust", () => {
  const sender = (fixture("ids.json") as IdVectors).ids[0].sender;
  const registers = ["😀", "\ue000"].map((key) => ({ sender, key, on: true, at: 1, nonce: "0" }));
  expect(projectReactions(registers).map(({ key }) => key)).toEqual(["\ue000", "😀"]);
});

test("reply apply fixtures converge in every order with duplicates", async () => {
  for (const item of (fixture("apply.json") as ApplyCase[]).filter(({ name }) => name.startsWith("reply-"))) {
    for (const copies of [1, 2]) {
      const events = copies === 1 ? item.events : [...item.events, ...item.events];
      for (const order of permutations(events)) {
        const store = createMemorySocialStore(peerCoreSnapshot(item.events[0].sender));
        const tx = await store.begin();
        for (const event of order) {
          const parsed = parse(new TextEncoder().encode(JSON.stringify(event.body)), 4000);
          if (parsed.type !== "known" || parsed.content.kind !== "text") throw new Error(`invalid fixture ${item.name}`);
          const messageId = id(event.sender, parsed.content.nonce);
          const message = text("thread", messageId, event.sender, parsed.content, 100);
          if (!message) throw new Error("expected text");
          if (await putMessage(tx, { message, nonce: parsed.content.nonce })) {
            await rememberQuote(tx, "thread", messageId, parsed.content.reply, 100);
            await resolveReplies(tx, "thread", messageId, 100);
          }
        }
        const messages = await pageMessages(tx, "thread", { limit: 50 });
        expect(messages.find((message) => message.text === "reply")?.reply, item.name).toEqual(item.expect.reply);
        const marks = await loadMarks(tx, item.expect.reply.to);
        const quotes = Object.fromEntries(Object.entries(marks?.body.quotes ?? {})
          .map(([key, quote]) => [key.replace(/^thread\//, ""), quote]));
        expect(quotes, item.name).toEqual(item.expect.quotes);
        expect(await findMessage(tx, "other-thread", item.expect.reply.to)).toBeUndefined();
        await tx.rollback();
      }
    }
  }
});
