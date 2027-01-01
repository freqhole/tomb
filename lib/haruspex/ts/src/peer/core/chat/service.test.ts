import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { base64url } from "../../../identity/foundation/base64url.js";
import type { PeerKey } from "../../../identity/index.js";
import { setLogSink } from "../../../log.js";
import { SEAL_TICKETS_FEATURE, SEAL_TICKETS_VERSION } from "../../../seal/tickets.js";
import type { SocialSnapshot, SocialStore } from "../../../social/core/contracts.js";
import { ORDERED_PAGE_MAX } from "../../../social/core/ordered.js";
import { SocialStoreError, type SocialStoreErrorCode } from "../../../social/core/store-error.js";
import { createIndexedDbSocialStore } from "../../../social/store/idb.js";
import { createMemorySocialStore } from "../../../social/store/memory.js";
import { settleScenario } from "../../../testing/peer/scenario.js";
import { cast } from "../../../testing/peer/cast.js";
import { buildAddressWorld, buildWorld } from "../../../testing/peer/world.js";
import { CHAT_CONTENT_TYPE, FRIENDSHIP_CONTENT_TYPE, ciphertextFromSealed, type ChatCursor, type PeerChatOptions } from "../../chat.js";
import { peerCoreSnapshot } from "../ids.js";
import { decodeWire, encodeWire } from "../relay/session.js";
import { MLS_KIND } from "../sealed/service.js";
import { text as applyText } from "./apply.js";
import { applyTarget, storeText } from "./backlog.js";
import { MESSAGE_KIND, applyRead, loadMarks, loadOut, pageMessages, putMessage, recipientRead, writeChatHistory } from "./records.js";
import { encode, id, pairThread, parse, target, textContent } from "./content.js";
import { createChat } from "./service.js";

const worlds: { peers: Record<string, { close(): Promise<void> }> }[] = [];
afterEach(async () => {
  for (const { peers } of worlds.splice(0)) await Promise.all(Object.values(peers).map((peer) => peer.close()));
  setLogSink(undefined);
});

let databases = 0;
const stores: readonly [string, (snapshot: SocialSnapshot) => SocialStore][] = [
  ["memory", createMemorySocialStore],
  ["indexeddb", (snapshot) => createIndexedDbSocialStore(`chat-apply-${databases++}`, snapshot)],
];

interface ApplyEvent {
  sender: PeerKey;
  thread?: string;
  body: { kind: string; text?: string };
}

const applyCases = (JSON.parse(readFileSync(new URL("../../../../../rust/fixtures/chat/apply.json", import.meta.url), "utf8")) as {
  name: string;
  thread?: string;
  start?: ApplyEvent | null;
  owner?: PeerKey;
  messages?: ChatCursor[];
  events: ApplyEvent[];
  expect: { text?: string; edited?: unknown; deleted?: unknown; readUpTo?: ChatCursor; statuses?: string[] };
}[]);

function* distinctOrders<T>(events: readonly T[]): Generator<T[]> {
  if (!events.length) yield [];
  for (const event of new Set(events)) {
    const index = events.indexOf(event);
    for (const rest of distinctOrders([...events.slice(0, index), ...events.slice(index + 1)])) yield [event, ...rest];
  }
}

it.each(stores)("converges on the shared edit/delete fixtures with duplicates (%s)", async (_, createStore) => {
  const me = cast.nancy.key;
  const store = createStore(peerCoreSnapshot(me));
  const encoder = new TextEncoder();
  for (const { name, thread, start, events, expect: expected } of applyCases) {
    if (thread === undefined || start === undefined) continue;
    for (const input of [events, [...events, ...events]]) {
      for (const order of distinctOrders(input)) {
        const tx = await store.begin();
        try {
          const writes = vi.spyOn(tx, "putOrdered");
          for (const event of start ? [start, ...order] : order) {
            const { sender, thread: conversation = thread } = event;
            const parsed = parse(encoder.encode(JSON.stringify(event.body)), 4_000);
            if (parsed.type === "dropped") continue;
            if (parsed.type !== "known") throw new Error(`unknown fixture content: ${name}`);
            const { content } = parsed;
            const messageId = id(sender, content.nonce);
            if (content.kind === "text") {
              const message = applyText(conversation, messageId, sender, content, 1000)!;
              await storeText(tx, { message, nonce: content.nonce }, 1000, content.reply);
            } else {
              await applyTarget(tx, { scope: { sender, peer: me, conversation }, id: messageId,
                target: target(content, sender)!, content }, 1000);
            }
          }
          const items = await pageMessages(tx, thread, { limit: 50 });
          expect(items, name).toHaveLength(1);
          const [{ text, edited = null, deleted = null, reactions }] = items;
          expect({ text, edited, deleted }, name).toEqual(expected);
          if (deleted) {
            expect(reactions ?? [], name).toEqual([]);
            const [row] = await tx.pageOrdered(MESSAGE_KIND, thread, { limit: 1 });
            expect(row.value, name).toMatchObject({ message: { text: "" } });
            expect(JSON.stringify(row.value), name).not.toMatch(/original|never persist me|must disappear/);
          }
          if (!start && order.findIndex(({ body }) => body.kind === "delete") < order.findIndex(({ body }) => body.kind === "text")) {
            expect(writes.mock.calls, name).toHaveLength(1);
            expect(writes.mock.calls[0][2].value, name).toMatchObject({ message: { text: "" } });
            expect(JSON.stringify(writes.mock.calls[0][2].value), name).not.toContain("never persist me");
          }
        } finally {
          await tx.rollback();
        }
      }
    }
  }
});

it.each(stores)("orders shared receipt permutations by stored cursor, not event time (%s)", async (_, createStore) => {
  const { owner, thread, messages, events, expect: expected } = applyCases.find(({ name }) => name === "read-cursor-beats-receipt-clock")!;
  if (!owner || !thread || !messages) throw new Error("missing receipt fixture fields");
  const store = createStore(peerCoreSnapshot(owner));
  const encoder = new TextEncoder();
  for (const input of [events, [...events, ...events]]) {
    for (const order of distinctOrders(input)) {
      const tx = await store.begin();
      try {
        for (const { at, id } of messages) await putMessage(tx, { nonce: id, message: {
          id, threadId: thread, sentAt: at, author: owner, text: "message", contentType: CHAT_CONTENT_TYPE, status: "delivered",
        } });
        for (const { sender, body } of order) {
          const parsed = parse(encoder.encode(JSON.stringify(body)), 4_000);
          if (parsed.type !== "known" || parsed.content.kind !== "read") throw new Error("invalid receipt fixture");
          await applyRead(tx, owner, thread, sender, parsed.content.to, 1000);
        }
        const page = await pageMessages(tx, thread, { limit: 50 });
        expect(messages.map(({ id }) => page.find((entry) => entry.id === id)?.status)).toEqual(expected.statuses);
        expect(await recipientRead(tx, thread)).toEqual(expected.readUpTo);
      } finally {
        await tx.rollback();
      }
    }
  }
});

it.each(stores)("fills history pages after cleared friendship lines (%s)", async (_, createStore) => {
  const me = cast.nancy.key;
  const store = createStore(peerCoreSnapshot(me));
  const tx = await store.begin();
  const add = (
    id: string, sentAt: number, contentType: typeof CHAT_CONTENT_TYPE | typeof FRIENDSHIP_CONTENT_TYPE, cleared = false,
  ) => putMessage(tx, {
    nonce: id,
    message: {
      id,
      threadId: "thread",
      sentAt,
      author: me,
      text: cleared ? "" : id,
      contentType,
      ...(cleared && { deleted: { at: sentAt, scope: "me" as const } }),
    },
  });
  try {
    await add("hidden-before", 50, FRIENDSHIP_CONTENT_TYPE, true);
    await add("visible-before", 40, CHAT_CONTENT_TYPE);
    await add("visible-after", 30, CHAT_CONTENT_TYPE);
    await add("hidden-after", 20, FRIENDSHIP_CONTENT_TYPE, true);

    const before = await pageMessages(tx, "thread", { limit: 1 });
    expect(before.map(({ id }) => id)).toEqual(["visible-before"]);

    const after = await pageMessages(tx, "thread", { after: { at: 10, id: "cursor" }, limit: 1 });
    expect(after.map(({ id }) => id)).toEqual(["visible-after"]);
  } finally {
    await tx.rollback();
  }
});

it.each(stores)("suppresses tombstoned arrivals, unread and stale parent quotes on replay (%s)", async (_, createStore) => {
  const sender = cast.sluggo.key;
  const notify = vi.fn();
  const chat: PeerChatOptions = {
    seal: {
      async seal() { return []; },
      async acked() { return []; },
      async open(body) {
        return { chats: [{ sender, peer: sender, contentType: CHAT_CONTENT_TYPE, body }], carry: [], taken: true };
      },
    },
  };
  const world = buildAddressWorld(["nancy", "sluggo"], undefined, undefined,
    (name) => name === "nancy" ? { chat, notify } : {}, undefined, createStore);
  worlds.push(world);
  const { nancy, sluggo } = world.peers;
  await nancy.addFriend(sluggo.key);
  await settleScenario(world.env);
  await sluggo.respondToRequest((await sluggo.snapshot()).requests.incoming[0].id, "accept");
  await settleScenario(world.env);

  const thread = pairThread(nancy.key, sender);
  const nonce = "00000000000000000000000000000001";
  const parent = id(sender, nonce);
  const replyNonce = "00000000000000000000000000000002";
  const reply = id(sender, replyNonce);
  const receive = async (content: Parameters<typeof encode>[0]) => {
    expect(await nancy.chat.receive(ciphertextFromSealed(encode(content)))).toEqual({ ok: true });
  };
  await receive({ v: 2, kind: "text", nonce: replyNonce, at: 1, text: "reply", reply: { to: parent, quote: "stale quote" } });
  expect((await nancy.chat.messages(thread).before(undefined, 1)).items[0].reply)
    .toEqual({ to: parent, state: "missing", quote: "stale quote" });
  await settleScenario(world.env);
  notify.mockClear();
  const events = vi.fn();
  nancy.chat.subscribe(events);
  const remove = { v: 2, kind: "delete", nonce: "00000000000000000000000000000003", at: 3, of: nonce } as const;
  await receive(remove);
  const text = textContent(nonce, 2, "never persist me");
  await receive(text);
  await receive({ v: 2, kind: "edit", nonce: "00000000000000000000000000000004", at: 4, of: nonce, rev: 1, text: "never restore me" });
  await receive(remove);
  await receive(text);
  await settleScenario(world.env);

  const history = await nancy.chat.messages(thread).before(undefined, 5);
  expect(history.items.map(({ id, text, reply }) => ({ id, text, reply }))).toEqual([
    { id: parent, text: "" },
    { id: reply, text: "reply", reply: { to: parent, state: "deleted" } },
  ]);
  expect((await nancy.snapshot()).chat).toMatchObject({ unreadTotal: 1, threads: [{ unread: 1, lastMessage: { text: "reply" } }] });
  expect(notify).not.toHaveBeenCalled();
  expect(events.mock.calls).toEqual([[{ type: "chat.changed", thread, message: parent }]]);
  const tx = await world.stores.nancy.begin();
  try {
    expect((await loadMarks(tx, parent))?.body.quotes).toEqual({});
  } finally {
    await tx.rollback();
  }
});

async function pairedChat(chat: PeerChatOptions, createStore?: (snapshot: SocialSnapshot) => SocialStore) {
  const world = buildAddressWorld(["nancy", "sluggo", "phil"], undefined, undefined,
    (name) => name === "nancy" ? { chat } : {}, undefined, createStore);
  worlds.push(world);
  const { nancy, sluggo, phil } = world.peers;
  for (const friend of [sluggo, phil]) {
    await nancy.addFriend(friend.key);
    await settleScenario(world.env);
    await friend.respondToRequest((await friend.snapshot()).requests.incoming[0].id, "accept");
    await settleScenario(world.env);
  }
  return { world, nancy, sluggo, phil, thread: pairThread(nancy.key, sluggo.key) };
}

it("edits authored text with coalescing and a revision cap, removes, and hides locally", async () => {
  const sealed: unknown[] = [];
  let online = true;
  const { world, nancy, sluggo, thread } = await pairedChat({
    seal: {
      async seal(to, _type, body) {
        if (!online) throw new Error("offline");
        sealed.push(JSON.parse(new TextDecoder().decode(body)));
        return [{ to, device: "device", out: sealed.length, sealed: ciphertextFromSealed(Uint8Array.of(1)) }];
      },
      async acked() { return []; },
      async open(body) { return { chats: [{ sender: sluggo.key, peer: sluggo.key, contentType: CHAT_CONTENT_TYPE, body }], carry: [], taken: true }; },
    },
    carrier: { async deliver() { return { ok: true, receipt: "delivered" }; } },
  });
  await nancy.chat.open(sluggo.key);
  const sent = await nancy.chat.send(thread, { text: "original" });
  if (!sent.ok) throw new Error(sent.detail);
  await settleScenario(world.env);
  const receive = (content: Parameters<typeof encode>[0]) => nancy.chat.receive(ciphertextFromSealed(encode(content)));
  const remoteNonce = "00000000000000000000000000000001";
  await receive(textContent(remoteNonce, 1, "theirs"));
  const theirs = id(sluggo.key, remoteNonce);
  const events = vi.fn();
  nancy.chat.subscribe(events);
  const outbox = () => nancy.outbox.list({ kind: "chat-message" });
  expect(await nancy.chat.edit(thread, theirs, "forged")).toMatchObject({ ok: false, reason: "not_found" });
  expect(await nancy.chat.remove(thread, theirs)).toMatchObject({ ok: false, reason: "not_found" });
  expect(await nancy.chat.hide(thread, theirs)).toEqual({ ok: true });
  expect(await nancy.chat.hide(thread, theirs)).toEqual({ ok: true });
  expect(await nancy.chat.edit(thread, sent.value, " ")).toMatchObject({ ok: false, reason: "invalid_text" });
  expect((await outbox()).items).toHaveLength(1);
  expect(sealed).toHaveLength(1);
  expect(events.mock.calls).toEqual([[{ type: "chat.changed", thread, message: theirs }]]);
  events.mockClear();

  online = false;
  expect(await nancy.chat.edit(thread, sent.value, "first draft")).toEqual({ ok: true });
  await settleScenario(world.env);
  expect(await nancy.chat.edit(thread, sent.value, "revision 1")).toEqual({ ok: true });
  await settleScenario(world.env);
  const pending = (await outbox()).items.filter(({ status }) => status === "waiting" || status === "pending");
  expect(pending).toHaveLength(1);
  expect((await nancy.chat.messages(thread).before(undefined, 1)).items[0]).toMatchObject({ text: "revision 1", edited: { count: 1 } });
  online = true;
  await nancy.outbox.retry(pending[0].id);
  for (let rev = 2; rev <= 10; rev++) {
    expect(await nancy.chat.edit(thread, sent.value, `revision ${rev}`)).toEqual({ ok: true });
    await settleScenario(world.env);
  }
  const cap = (await outbox()).items.length;
  expect(await nancy.chat.edit(thread, sent.value, "over cap")).toMatchObject({ ok: false, reason: "limit_reached" });
  expect(await nancy.chat.edit(thread, sent.value, "revision 10")).toEqual({ ok: true });
  expect((await outbox()).items).toHaveLength(cap);
  expect(await nancy.chat.remove(thread, sent.value)).toEqual({ ok: true });
  expect(await nancy.chat.remove(thread, sent.value)).toEqual({ ok: true });
  await settleScenario(world.env);
  expect(sealed.slice(1)).toEqual([
    ...Array.from({ length: 10 }, (_, i) => expect.objectContaining({ kind: "edit", rev: i + 1, text: `revision ${i + 1}` })),
    expect.objectContaining({ kind: "delete" }),
  ]);
  expect(events.mock.calls).toEqual(Array.from({ length: 12 }, () => [{ type: "chat.changed", thread, message: sent.value }]));
  expect((await nancy.chat.messages(thread).before(undefined, 2)).items.map(({ text, deleted }) => [text, deleted?.scope]))
    .toEqual([["", "everyone"], ["", "me"]]);
});

it("coalesces direct receipts through the outbox without sending group or sibling read markers", async () => {
  const sender = cast.sluggo.key;
  const seal = vi.fn(async () => { throw new Error("offline"); });
  const { world, nancy, phil, thread } = await pairedChat({
    seal: {
      seal, async acked() { return []; },
      async open(body) { return { chats: [{ sender, peer: sender, contentType: CHAT_CONTENT_TYPE, body }], carry: [], taken: true }; },
    },
  });
  const nonces = [1, 2].map((n) => String(n).padStart(32, "0"));
  for (const [index, nonce] of nonces.entries()) {
    expect(await nancy.chat.receive(ciphertextFromSealed(encode(textContent(nonce, index + 1, `message ${index}`)))))
      .toEqual({ ok: true });
  }
  const [older, newer] = nonces.map((nonce, index) => ({ at: index + 1, id: id(sender, nonce) }));
  expect(await nancy.chat.markRead(thread, older)).toEqual({ ok: true });
  await settleScenario(world.env);
  const outbox = () => nancy.outbox.list({ kind: "chat-message" });
  const before = (await outbox()).items;
  expect(before).toHaveLength(1);
  expect(await nancy.chat.markRead(thread, newer)).toEqual({ ok: true });
  expect(await nancy.chat.markRead(thread, older)).toEqual({ ok: true });
  const store = world.stores.nancy;
  for (const [threadId, members] of [["group", [nancy.key, sender, phil.key]], ["sibling", [nancy.key]]] as const) {
    await writeChatHistory(store, { thread: { threadId, members: [...members], createdAt: 0 }, messages: [
      { id: newer.id, author: sender, sentAt: newer.at, text: "local" },
    ] });
    expect(await nancy.chat.markRead(threadId, newer)).toEqual({ ok: true });
  }
  await settleScenario(world.env);
  expect((await outbox()).items.map(({ id, target }) => ({ id, target }))).toEqual([{ id: before[0].id, target: sender }]);
  const tx = await store.begin();
  expect((await loadOut(tx, before[0].id))?.body).toMatchObject({ conversation: thread, content: { kind: "read", to: newer.id } });
  await tx.rollback();
  for (const entry of await nancy.chat.threads()) expect(entry.readUpTo).toEqual(newer);
  expect(seal).toHaveBeenCalledTimes(1);
});

it("counts direct recipient delivery and does not downgrade a read on a later acknowledgement", async () => {
  const friend = cast.sluggo.key;
  const self = cast.nancy.key;
  let sender = friend;
  let held = true;
  let start!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  const release = new Promise<void>((resolve) => { finish = resolve; });
  const { world, nancy, thread } = await pairedChat({
    seal: {
      async seal(to) {
        return [self, to].map((recipient, out) => ({ to: recipient, out, device: "device", sealed: ciphertextFromSealed(Uint8Array.of(1)) }));
      },
      async acked() { return []; },
      async open(body) { return { chats: [{ sender, peer: friend, contentType: CHAT_CONTENT_TYPE, body }], carry: [], taken: true }; },
    },
    carrier: {
      async deliver({ to }) {
        if (held) return { ok: true, receipt: to === friend ? "held" : "delivered" };
        if (to === friend) { start(); await release; }
        return { ok: true, receipt: to === friend ? "delivered" : "held" };
      },
    },
  });
  await nancy.chat.open(friend);
  const recent = async () => (await nancy.chat.messages(thread).before(undefined, 5)).items;
  expect(await nancy.chat.send(thread, { text: "held for friend" })).toMatchObject({ ok: true });
  await settleScenario(world.env);
  expect((await recent())[0].status).toBe("sent");
  held = false;
  const send = await nancy.chat.send(thread, { text: "open before acknowledgement" });
  if (!send.ok) throw new Error(send.detail);
  await started;
  try {
    const events = vi.fn();
    nancy.chat.subscribe(events);
    const read = { v: 2, kind: "read", nonce: "00000000000000000000000000000001", at: 10, to: send.value } as const;
    const receive = () => nancy.chat.receive(ciphertextFromSealed(encode(read)));
    sender = self;
    expect(await receive()).toEqual({ ok: true });
    expect((await recent())[0].status).toBe("pending");
    sender = friend;
    expect(await receive()).toEqual({ ok: true });
    expect(await receive()).toEqual({ ok: true });
    expect((await recent()).map(({ status }) => status)).toEqual(["read", "read"]);
    finish();
    await settleScenario(world.env);
    expect((await recent()).map(({ status }) => status)).toEqual(["read", "read"]);
    expect(events.mock.calls).toEqual([[{ type: "chat.status", thread, message: send.value, status: "read" }]]);
  } finally {
    finish();
  }
});

it("counts delivered only when a device of the friend took every item meant for it", async () => {
  const friend = cast.sluggo.key;
  let refuse = "b";
  const { world, nancy, thread } = await pairedChat({
    seal: {
      // a welcome then the message, per device of the friend.
      async seal(to) {
        return ["a", "b"].flatMap((device, at) => [0, 1].map((step) =>
          ({ to, device, out: at * 2 + step, sealed: ciphertextFromSealed(Uint8Array.of(1)) })));
      },
      async acked() { return []; },
      async open() { return { chats: [], carry: [], taken: false }; },
    },
    carrier: {
      async deliver({ device, out }) {
        return device === refuse && out % 2 === 1 ? { ok: false, reason: "no device or relay took the item" } : { ok: true, receipt: "delivered" };
      },
    },
  });
  await nancy.chat.open(friend);
  const status = async () => (await nancy.chat.messages(thread).before(undefined, 1)).items[0].status;
  expect(await nancy.chat.send(thread, { text: "one device took it" })).toMatchObject({ ok: true });
  await settleScenario(world.env);
  expect(await status()).toBe("delivered");
  refuse = "a";
  expect(await nancy.chat.send(thread, { text: "only the welcome went" })).toMatchObject({ ok: true });
  await settleScenario(world.env);
  expect(await status()).toBe("pending");
  expect((await nancy.outbox.list({ kind: "chat-message" })).items.map(({ status }) => status)).toContain("waiting");
});

it.each(stores)("clears multiple history pages atomically and preserves local fences, sync and queued sends (%s)", async (_, createStore) => {
  let sender = cast.sluggo.key;
  let online = false;
  const carrier = vi.fn(async () => ({ ok: true as const, receipt: "delivered" as const }));
  const { world, nancy, phil, thread } = await pairedChat({
    seal: {
      async seal(to) {
        if (!online) throw new Error("offline");
        return [{ to, device: "device", out: 1, sealed: ciphertextFromSealed(Uint8Array.of(1)) }];
      },
      async acked() { return []; },
      async open(body) { return { chats: [{ sender, peer: sender, contentType: CHAT_CONTENT_TYPE, body }], carry: [], taken: true }; },
    },
    carrier: { deliver: carrier },
  }, snapshot => snapshot.localPeer === cast.nancy.key ? createStore(snapshot) : createMemorySocialStore(snapshot));
  const untouched = pairThread(nancy.key, phil.key);
  const nonce = "00000000000000000000000000000001";
  const receive = (content: Parameters<typeof encode>[0]) => nancy.chat.receive(ciphertextFromSealed(encode(content)));
  const quoteTarget = "00000000000000000000000000000002";
  const old = { ...textContent(nonce, 700, "private body"), reply: { to: quoteTarget, quote: "private quote" } };
  expect(await receive(old)).toEqual({ ok: true });
  sender = phil.key;
  expect(await receive({ ...textContent(nonce, 701, "unrelated body"), reply: { to: quoteTarget, quote: "unrelated quote" } })).toEqual({ ok: true });
  sender = cast.sluggo.key;
  const store = world.stores.nancy;
  await writeChatHistory(store, { thread: { threadId: thread, members: [nancy.key, sender], createdAt: 0 },
    messages: Array.from({ length: ORDERED_PAGE_MAX }, (_, i) => ({ id: `bulk-${i}`, author: sender, sentAt: i + 1, text: "private history" })),
  });
  await writeChatHistory(store, { thread: { threadId: "not-owned", members: [phil.key, sender], createdAt: 0 }, messages: [] });
  const readUpTo = { at: 1, id: "bulk-0" };
  expect(await nancy.chat.markRead(thread, readUpTo)).toEqual({ ok: true });
  const queued = await nancy.chat.send(thread, { text: "queued after clear" });
  if (!queued.ok) throw new Error(queued.detail);
  await settleScenario(world.env);
  const receipt = { v: 2, kind: "read", nonce: quoteTarget, to: queued.value, at: 900 } as const;
  expect(await receive(receipt)).toEqual({ ok: true });
  const events = vi.fn();
  nancy.chat.subscribe(events);
  const outbox = () => nancy.outbox.list({ kind: "chat-message" });
  const notices = async () => (await nancy.notifications.list()).filter(({ kind }) => kind === "chat-message").map(({ target }) => target.id).sort();
  const cursorBefore = (await nancy.chat.threads()).find(({ id }) => id === thread)?.lastMessage;
  expect(cursorBefore?.status).toBe("read");
  expect(await notices()).toEqual([thread, untouched].sort());
  const corrupt = await store.begin();
  await corrupt.putOrdered(MESSAGE_KIND, thread, { at: 0, id: "late-page", value: null });
  await corrupt.commit();
  expect(await nancy.chat.clear(thread)).toMatchObject({ ok: false, reason: "failed" });
  expect(await notices()).toEqual([thread, untouched].sort());
  expect((await nancy.chat.messages(thread).before(undefined, 1)).items[0]).toEqual(cursorBefore);
  expect(events).not.toHaveBeenCalled();

  const fix = await store.begin();
  await fix.replaceOrdered(MESSAGE_KIND, thread, "late-page", {
    nonce: "late-page", message: { id: "late-page", threadId: thread, sentAt: 0, author: sender, text: "late page", contentType: CHAT_CONTENT_TYPE },
  });
  await fix.commit();
  const deletion = { v: 2, kind: "delete", nonce: quoteTarget, at: 901, of: nonce } as const;
  expect(await receive(deletion)).toEqual({ ok: true });
  expect((await nancy.chat.messages(thread).before(undefined, 100)).items
    .find(row => row.id === id(sender, nonce))?.deleted?.scope).toBe("everyone");
  expect(await nancy.chat.clear("not-owned")).toMatchObject({ ok: false, reason: "not_found" });
  events.mockClear();
  const queuedBefore = await outbox();
  expect(await nancy.chat.clear(thread)).toEqual({ ok: true });
  expect(await nancy.chat.clear(thread)).toEqual({ ok: true });
  expect(events).toHaveBeenCalledTimes(ORDERED_PAGE_MAX + 3);
  expect(await outbox()).toEqual(queuedBefore);
  expect(carrier).not.toHaveBeenCalled();
  expect(await notices()).toEqual([untouched]);
  const check = await store.begin();
  expect((await loadMarks(check, quoteTarget))?.body.quotes).toEqual({ [`${untouched}/${id(phil.key, nonce)}`]: "unrelated quote" });
  expect(await recipientRead(check, thread)).toEqual({ at: cursorBefore!.sentAt, id: queued.value });
  await check.rollback();

  await nancy.restart();
  expect((await nancy.chat.threads()).find(({ id }) => id === thread)).toEqual(expect.objectContaining({ unread: 0, readUpTo }));
  expect((await nancy.chat.threads()).find(({ id }) => id === thread)?.lastMessage).toBeUndefined();
  const history = nancy.chat.messages(thread);
  const first = await history.before(undefined, ORDERED_PAGE_MAX);
  const last = await history.before(first.next, ORDERED_PAGE_MAX);
  expect([...first.items, ...last.items].map(({ text, deleted }) => [text, deleted?.scope]))
    .toEqual(Array.from({ length: ORDERED_PAGE_MAX + 3 }, () => ["", "me"]));
  for (const body of [old, { v: 2, kind: "edit", nonce: quoteTarget, at: 901, of: nonce, rev: 1, text: "never restore" },
    { ...deletion, nonce: "00000000000000000000000000000004" }] as const) {
    expect(await receive(body)).toEqual({ ok: true });
  }
  expect((await history.before(undefined, 100)).items.find(row => row.id === id(sender, nonce))?.deleted?.scope).toBe("me");
  expect(await notices()).toEqual([]);
  online = true;
  expect(await nancy.outbox.retry(queued.value)).toMatchObject({ ok: true, value: { status: "delivered" } });
  expect(carrier).toHaveBeenCalledTimes(1);
  expect((await history.before(undefined, 1)).items[0]).toMatchObject({ id: queued.value, text: "", deleted: { scope: "me" } });
  expect((await history.before(undefined, 1)).items[0].status).toBeUndefined();
  expect(await receive(textContent("00000000000000000000000000000003", 902, "new incoming"))).toEqual({ ok: true });
  expect(await notices()).toEqual([thread]);
  expect((await nancy.chat.threads()).find(({ id }) => id === thread)).toMatchObject({ unread: 1, lastMessage: { text: "new incoming" } });
});

async function seeded() {
  const world = buildWorld(["nancy", "sluggo", "phil"]);
  worlds.push(world);
  const { nancy, sluggo, phil } = world.peers;
  const older = pairThread(nancy.key, phil.key);
  const newer = pairThread(nancy.key, sluggo.key);
  const seed = (thread: string, label: string, at: number, author: PeerKey) => writeChatHistory(world.stores.nancy, {
    thread: { threadId: thread, members: [nancy.key, author], createdAt: at },
    messages: [1, 2, 3].map((n) => ({ id: `${label}-${n}`, author, sentAt: at + n, text: `${label} ${n}` })),
  });
  await seed(older, "older", 1000, phil.key);
  await seed(newer, "newer", 2000, sluggo.key);
  return { world, nancy, sluggo, older, newer };
}

it("lists threads by latest activity and moves the read marker forward only", async () => {
  const { nancy, sluggo, older, newer } = await seeded();
  const threads = await nancy.chat.threads();
  expect(threads.map(({ id, unread, lastActivityAt }) => ({ id, unread, lastActivityAt }))).toEqual([
    { id: newer, unread: 3, lastActivityAt: 2003 }, { id: older, unread: 3, lastActivityAt: 1003 },
  ]);
  expect(threads[0].members).toEqual([sluggo.key]);
  expect(await nancy.chat.markRead(newer, { at: 2002, id: "newer-2" })).toEqual({ ok: true });
  expect(await nancy.chat.markRead(newer, { at: 2001, id: "newer-1" })).toEqual({ ok: true });
  const after = await nancy.snapshot();
  expect(after.chat.threads.find(({ id }) => id === newer)).toMatchObject({ unread: 1, readUpTo: { at: 2002, id: "newer-2" } });
  expect(after.chat.unreadTotal).toBe(4);
  expect(after.chat.threads[0].members[0]).toMatchObject({ id: sluggo.key });
  expect(await nancy.chat.markRead("missing", { at: 1, id: "x" })).toMatchObject({ ok: false, reason: "not_found" });
});

it("pages history in both directions with a cursor that continues the walk", async () => {
  const { nancy, older } = await seeded();
  const history = nancy.chat.messages(older);
  const first = await history.before(undefined, 2);
  expect(first.items.map(({ id }) => id)).toEqual(["older-3", "older-2"]);
  const second = await history.before(first.next, 2);
  expect(second).toEqual({ items: [expect.objectContaining({ id: "older-1" })] });
  const forward = await history.after({ at: 1001, id: "older-1" }, 1);
  expect(forward.items.map(({ id }) => id)).toEqual(["older-2"]);
  expect((await history.after(forward.next!, 5)).items.map(({ id }) => id)).toEqual(["older-3"]);
  expect(await nancy.chat.messages("missing").before(undefined, 5)).toEqual({ items: [] });
});

it("answers send and open with typed failures and never sends", async () => {
  const logs: string[] = [];
  setLogSink((_level, line) => logs.push(line));
  const { world, nancy, sluggo, older } = await seeded();
  expect(await nancy.chat.send(older, { text: "x".repeat(4001) }))
    .toMatchObject({ ok: false, reason: "limit_reached", limit: "chatText", max: 4000, current: 4001 });
  expect(await nancy.chat.send(older, { text: "😀".repeat(4000) })).toMatchObject({ ok: false, reason: "unavailable" });
  expect(await nancy.chat.send(older, { text: "  " })).toMatchObject({ ok: false, reason: "invalid_text" });
  expect(await nancy.chat.send("missing", { text: "hi" })).toMatchObject({ ok: false, reason: "not_found" });
  expect(await nancy.chat.open(sluggo.key)).toMatchObject({ ok: false, reason: "not_a_friend" });
  expect(await nancy.addFriend(sluggo.key)).toMatchObject({ ok: true });
  await settleScenario(world.env);
  const request = (await sluggo.snapshot()).requests.incoming[0];
  expect(await sluggo.respondToRequest(request.id, "accept")).toMatchObject({ ok: true });
  await settleScenario(world.env);
  expect(await nancy.chat.open(sluggo.key)).toMatchObject({ ok: false, reason: "unavailable" });
  expect((await nancy.chat.messages(older).before(undefined, 10)).items).toHaveLength(3);
  expect(logs).toContain('[hx peer.core.chat.text-limit] chat queue refused {"reason":"limit_reached"}');
  expect(logs).toContain('[hx peer.core.chat.text-invalid] chat queue refused {"reason":"invalid_text"}');
  expect(logs.join(" ")).not.toContain("😀");
});

it("logs typed store and validation failures without details, preserving the result", async () => {
  const validation = z.string().min(20, "private validation").safeParse("short");
  if (validation.success) throw new Error("expected invalid test input");
  const codes: SocialStoreErrorCode[] = [
    "conflict", "claim_conflict", "claim_mismatch", "unavailable", "unsupported_version", "corrupt_record",
  ];
  const cases: { error: Error; reason: string }[] = [
    ...codes.map(code => ({ error: new SocialStoreError(code, "private store", undefined, "private key"), reason: code })),
    { error: validation.error, reason: "zod_error" },
    { error: new Error("private exception"), reason: "failed" },
  ];
  const logs: string[] = [];
  setLogSink((_level, line) => logs.push(line));
  for (const { error, reason } of cases) {
    const chat = createChat(async () => { throw error; });
    expect(await chat.api.send("private thread", { text: "private draft" }))
      .toEqual({ ok: false, reason: "failed", detail: error.message });
    expect(logs.at(-1)).toBe(`[hx peer.core.chat.thread-failed] chat action failed {"reason":"${reason}"}`);
    expect(await chat.api.open(cast.sluggo.key))
      .toEqual({ ok: false, reason: "failed", detail: error.message });
    expect(logs.at(-1)).toBe(`[hx peer.core.chat.open-failed] chat open failed {"reason":"${reason}"}`);
    expect(await chat.api.receive(ciphertextFromSealed(new Uint8Array([1]))))
      .toEqual({ ok: false, reason: "failed", detail: error.message });
    expect(logs.at(-1)).toBe(`[hx peer.core.chat.receive-failed] chat receive failed {"reason":"${reason}"}`);
  }
  expect(logs.join(" ")).not.toContain("private");
});

it("hides a legacy thread, refuses sends to it, and receives in the derived thread", async () => {
  const sender = cast.sluggo.key;
  const seal = {
    seal: vi.fn(), acked: vi.fn(),
    open: vi.fn(async (body: Uint8Array) => ({
      chats: [{ sender, peer: sender, contentType: "haruspex:chat", body }], carry: [], taken: true,
    })),
  };
  const world = buildAddressWorld(["nancy", "sluggo"], undefined, undefined, () => ({ chat: { seal } }));
  worlds.push(world);
  const { nancy, sluggo } = world.peers;
  await nancy.addFriend(sluggo.key);
  await settleScenario(world.env);
  await sluggo.respondToRequest((await sluggo.snapshot()).requests.incoming[0].id, "accept");
  await settleScenario(world.env);
  const legacy = "chat-thread:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  await writeChatHistory(world.stores.nancy, {
    thread: { threadId: legacy, members: [nancy.key, sluggo.key], createdAt: 1 },
    messages: [{ id: "old", author: sluggo.key, sentAt: 2, text: "old preview" }],
  });
  expect(await nancy.chat.send(legacy, { text: "hello" })).toMatchObject({ ok: false, reason: "stale_thread" });
  expect((await nancy.outbox.list({ kind: "chat-message" })).items).toEqual([]);
  expect(seal.seal).not.toHaveBeenCalled();
  expect(await nancy.chat.threads()).toEqual([]);
  expect((await nancy.snapshot()).chat).toMatchObject({ threads: [], unreadTotal: 0 });
  const inbox = nancy.inbox.list({ kind: "chat-message" });
  await vi.waitFor(() => expect(inbox.status()).toBe("idle"));
  expect(inbox.items()).toEqual([]);

  const body = encode(textContent("00000000000000000000000000000001", 3, "new preview"));
  expect(await nancy.chat.receive(ciphertextFromSealed(body))).toEqual({ ok: true });
  const thread = pairThread(nancy.key, sluggo.key);
  expect((await nancy.chat.messages(thread).before(undefined, 10)).items.map(message => message.text)).toEqual(["new preview"]);
  const snapshot = (await nancy.snapshot()).chat;
  expect(snapshot.threads).toHaveLength(1);
  expect(snapshot).toMatchObject({ unreadTotal: 1, threads: [{ id: thread, unread: 1, lastMessage: { text: "new preview" } }] });
  const updatedInbox = nancy.inbox.list({ kind: "chat-message" });
  await vi.waitFor(() => expect(updatedInbox.status()).toBe("idle"));
  expect(updatedInbox.items().map(entry => entry.target.id)).toEqual([thread]);
});

it("caps active reactions and replaces an unsealed register without adding an outbox item", async () => {
  const chat: PeerChatOptions = {
    seal: {
      async seal() { throw new Error("waiting for a device"); },
      async acked() { return []; },
      async open() { return { chats: [], carry: [], taken: false }; },
    },
  };
  const world = buildAddressWorld(["nancy", "sluggo"], undefined, undefined, (name) => name === "nancy" ? { chat } : {});
  worlds.push(world);
  const { nancy, sluggo } = world.peers;
  await nancy.addFriend(sluggo.key);
  await settleScenario(world.env);
  await sluggo.respondToRequest((await sluggo.snapshot()).requests.incoming[0].id, "accept");
  await settleScenario(world.env);
  const thread = pairThread(nancy.key, sluggo.key);
  const message = id(sluggo.key, "00000000000000000000000000000001");
  await writeChatHistory(world.stores.nancy, {
    thread: { threadId: thread, members: [nancy.key, sluggo.key], createdAt: 1 },
    messages: [{ id: message, author: sluggo.key, sentAt: 1, text: "parent" }],
  });
  expect(await nancy.chat.react(thread, message, "\n", true)).toMatchObject({ ok: false, reason: "invalid_reaction" });
  for (let index = 0; index < 16; index++) {
    expect(await nancy.chat.react(thread, message, `key${index}`, true)).toEqual({ ok: true });
  }
  await settleScenario(world.env);
  expect(await nancy.chat.react(thread, message, "overflow", true)).toMatchObject({ ok: false });
  expect(await nancy.chat.react(thread, message, "key0", false)).toEqual({ ok: true });
  const outbox = await nancy.outbox.list({ kind: "chat-message", limit: 100 });
  expect(outbox.items.filter(({ status }) => status === "pending" || status === "waiting")).toHaveLength(16);
  const [parent] = (await nancy.chat.messages(thread).before(undefined, 1)).items;
  expect(parent.reactions).toHaveLength(15);
  expect(parent.reactions?.some(({ key }) => key === "key0")).toBe(false);
  expect(await nancy.chat.react(thread, message, "overflow", true)).toEqual({ ok: true });
});

it("sends a bounded parent quote and app data in sealed content", async () => {
  const bodies: unknown[] = [];
  const chat: PeerChatOptions = {
    seal: {
      async seal(_to, _type, body) {
        bodies.push(JSON.parse(new TextDecoder().decode(body)));
        return [];
      },
      async acked() { return []; },
      async open() { return { chats: [], carry: [], taken: false }; },
    },
    carrier: { async deliver() { return { ok: true, receipt: "delivered" }; } },
  };
  const world = buildAddressWorld(["nancy", "sluggo"], undefined, undefined, (name) => name === "nancy" ? { chat } : {});
  worlds.push(world);
  const { nancy, sluggo } = world.peers;
  await nancy.addFriend(sluggo.key);
  await settleScenario(world.env);
  await sluggo.respondToRequest((await sluggo.snapshot()).requests.incoming[0].id, "accept");
  await settleScenario(world.env);
  const thread = pairThread(nancy.key, sluggo.key);
  const parent = id(sluggo.key, "00000000000000000000000000000001");
  await writeChatHistory(world.stores.nancy, {
    thread: { threadId: thread, members: [nancy.key, sluggo.key], createdAt: 1 },
    messages: [{ id: parent, author: sluggo.key, sentAt: 1, text: "😀".repeat(150) }],
  });
  const sent = await nancy.chat.send(thread, { text: "reply", replyTo: parent, ext: { example: { value: 1 } } });
  expect(sent.ok).toBe(true);
  await settleScenario(world.env);
  expect(bodies).toContainEqual(expect.objectContaining({
    kind: "text", text: "reply", reply: { to: parent, quote: "😀".repeat(140) }, ext: { example: { value: 1 } },
  }));
  expect((await nancy.chat.messages(thread).before(undefined, 2)).items[0]).toMatchObject({
    reply: { to: parent, state: "held" }, ext: { example: { value: 1 } },
  });
});

it("returns a pending message before an unreachable carrier finishes, then delivers on retry", async () => {
  let release = () => {};
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let start = () => {};
  const started = new Promise<void>((resolve) => { start = resolve; });
  let attempts = 0;
  const chat: PeerChatOptions = {
    seal: {
      async seal(to) { return [{ to, device: "device", out: 1, sealed: ciphertextFromSealed(new Uint8Array([42])) }]; },
      async acked() { return []; },
      async open() { return { chats: [], carry: [], taken: false }; },
    },
    carrier: {
      async deliver() {
        if (attempts++ === 0) {
          start();
          await blocked;
          return { ok: false, reason: "offline" };
        }
        if (attempts === 2) throw new SocialStoreError("conflict", "private carrier failure");
        return { ok: true, receipt: "delivered" };
      },
    },
  };
  const world = buildAddressWorld(["nancy", "sluggo"], undefined, undefined, (name) => name === "nancy" ? { chat } : {});
  worlds.push(world);
  const { nancy, sluggo } = world.peers;
  await nancy.addFriend(sluggo.key);
  await settleScenario(world.env);
  await sluggo.respondToRequest((await sluggo.snapshot()).requests.incoming[0].id, "accept");
  await settleScenario(world.env);
  const opened = await nancy.chat.open(sluggo.key);
  if (!opened.ok) throw new Error(opened.detail);
  const logs: string[] = [];
  setLogSink((_level, line) => logs.push(line));
  try {
    const sent = await Promise.race([
      nancy.chat.send(opened.value, { text: "hello" }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("send waited for delivery")), 1000)),
    ]);
    if (!sent.ok) throw new Error(sent.detail);
    await started;
    expect((await nancy.chat.messages(opened.value).before(undefined, 1)).items[0])
      .toMatchObject({ id: sent.value, status: "pending" });
    release();
    await settleScenario(world.env);
    expect(await nancy.outbox.retry(sent.value)).toMatchObject({ ok: true, value: { status: "waiting" } });
    expect(logs).toContain('[hx peer.core.chat.carry-retry] chat delivery will retry {"reason":"conflict"}');
    expect(logs.join(" ")).not.toContain("private");
    expect(await nancy.outbox.retry(sent.value)).toMatchObject({ ok: true, value: { status: "delivered" } });
    expect((await nancy.chat.messages(opened.value).before(undefined, 1)).items[0].status).toBe("delivered");
  } finally {
    release();
  }
});

it("acknowledges only sealed relay items opened by the end of the batch", async () => {
  let welcomed = false;
  const chat: PeerChatOptions = {
    seal: {
      async seal() { return []; },
      async acked() { return []; },
      async open(sealed) {
        const kind = sealed.at(-1);
        if (kind === 2) welcomed = true;
        return { chats: [], carry: [], taken: welcomed && kind !== 3 };
      },
    },
  };
  const world = buildAddressWorld(["nancy", "sluggo"], undefined, undefined, (name) => name === "nancy" ? { chat } : {});
  worlds.push(world);
  const { nancy, sluggo } = world.peers;
  await settleScenario(world.env);
  const dial = await world.network.transportFor(sluggo.key).dial(nancy.key);
  if (!dial.ok) throw new Error("nancy is unreachable");
  try {
    await dial.stream.send(encodeWire({
      type: "hello", v: 1, nodeId: sluggo.key,
      capabilities: { browse: "knock", features: { [SEAL_TICKETS_FEATURE]: SEAL_TICKETS_VERSION } },
    }));
    await dial.stream.send(encodeWire({
      type: "haruspex:relay-items", v: 1,
      items: [1, 2, 3].map((kind) => ({ id: String(kind), kind: MLS_KIND, payload: base64url(Uint8Array.of(kind)), suite: "mls-1" })),
    }));
    const frames = dial.stream.frames()[Symbol.asyncIterator]();
    const hello = await frames.next();
    expect(hello.done ? undefined : decodeWire(hello.value)).toMatchObject({ type: "hello-ok" });
    const reply = await frames.next();
    expect(reply.done ? undefined : decodeWire(reply.value)).toEqual({ type: "haruspex:relay-taken", v: 1, ids: ["2", "1"] });
  } finally {
    dial.stream.close();
  }
});

it("stamps a sent message after the newest one in its thread, even on a clock that runs behind", async () => {
  const chat: PeerChatOptions = {
    seal: {
      async seal(to) { return [{ to, device: "device", out: 1, sealed: ciphertextFromSealed(new Uint8Array([42])) }]; },
      async acked() { return []; },
      async open() { return { chats: [], carry: [], taken: false }; },
    },
    carrier: { async deliver() { return { ok: true, receipt: "delivered" }; } },
  };
  const world = buildAddressWorld(["nancy", "sluggo"], undefined, undefined, (name) => name === "nancy" ? { chat } : {});
  worlds.push(world);
  const { nancy, sluggo } = world.peers;
  await nancy.addFriend(sluggo.key);
  await settleScenario(world.env);
  await sluggo.respondToRequest((await sluggo.snapshot()).requests.incoming[0].id, "accept");
  await settleScenario(world.env);
  const thread = pairThread(nancy.key, sluggo.key);
  const ahead = world.env.clock.now() + 5000;
  await writeChatHistory(world.stores.nancy, {
    thread: { threadId: thread, members: [nancy.key, sluggo.key], createdAt: ahead },
    messages: [{ id: "from-sluggo", author: sluggo.key, sentAt: ahead, text: "/help" }],
  });
  const sent = await nancy.chat.send(thread, { text: "a reply" });
  if (!sent.ok) throw new Error(sent.detail);
  expect((await nancy.chat.messages(thread).before(undefined, 2)).items.map(({ id, sentAt }) => ({ id, sentAt })))
    .toEqual([{ id: sent.value, sentAt: ahead + 1 }, { id: "from-sluggo", sentAt: ahead }]);
});

it("applies viewing context and mute to incoming chat notifications", async () => {
  let sender: PeerKey;
  const notify = vi.fn();
  const chat: PeerChatOptions = {
    seal: {
      async seal() { return []; },
      async acked() { return []; },
      async open(body) {
        return { chats: [{ sender, peer, contentType: "haruspex:chat", body }], carry: [], taken: true };
      },
    },
  };
  const world = buildAddressWorld(["nancy", "sluggo"], undefined, undefined,
    (name) => name === "nancy" ? { chat, notify } : {});
  worlds.push(world);
  const { nancy, sluggo } = world.peers;
  const peer = sluggo.key;
  const thread = pairThread(nancy.key, sluggo.key);
  const events = vi.fn();
  nancy.subscribeEvents(events);
  sender = sluggo.key;
  await nancy.addFriend(sluggo.key);
  await settleScenario(world.env);
  await sluggo.respondToRequest((await sluggo.snapshot()).requests.incoming[0].id, "accept");
  await settleScenario(world.env);
  notify.mockClear();
  let sequence = 0;
  const receive = async () => {
    const n = ++sequence;
    const body = encode(textContent(n.toString(16).padStart(32, "0"), n, `private ${n}`));
    expect(await nancy.chat.receive(ciphertextFromSealed(body))).toEqual({ ok: true });
    await settleScenario(world.env);
  };
  await nancy.notifications.setContext({ focused: true });
  await receive();
  expect((await nancy.chat.threads())[0].unread).toBe(1);
  expect(notify).not.toHaveBeenCalled();
  expect(events.mock.calls.filter(([event]) => event.type === "chat.sound")).toHaveLength(1);
  await nancy.notifications.setContext({ focused: true, thread });
  expect((await nancy.chat.threads())[0].unread).toBe(0);
  await receive();
  expect((await nancy.chat.threads())[0].unread).toBe(0);
  await nancy.notifications.setContext({ focused: false, thread });
  expect(await nancy.chat.mute(thread, true)).toEqual({ ok: true });
  expect((await nancy.chat.threads())[0].muted).toBe(true);
  await receive();
  expect((await nancy.chat.threads())[0].unread).toBe(1);
  expect(notify).not.toHaveBeenCalled();
  expect(await nancy.chat.mute(thread, false)).toEqual({ ok: true });
  expect((await nancy.chat.threads())[0].muted).toBe(false);
  await receive();
  await receive();
  expect(notify).toHaveBeenCalledTimes(1);
  expect(events.mock.calls.filter(([event]) => event.type === "chat.sound")).toHaveLength(1);
  expect(notify.mock.calls[0][0]).toMatchObject({
    kind: "chat-message", actor: { id: sluggo.key }, target: { id: thread },
    body: { key: "inbox-notification-open" },
  });
  sender = nancy.key;
  const unread = (await nancy.chat.threads())[0].unread;
  await receive();
  expect(notify).toHaveBeenCalledTimes(1);
  expect((await nancy.chat.threads())[0].unread).toBe(unread);
  expect((await nancy.chat.messages(thread).before(undefined, 1)).items[0]).toMatchObject({ author: nancy.key });
  expect((await nancy.notifications.list((item) => item.kind === "chat-message"))).toHaveLength(1);
  await nancy.notifications.setContext({ focused: true, thread });
  expect(await nancy.notifications.list((item) => item.kind === "chat-message")).toEqual([]);
});
