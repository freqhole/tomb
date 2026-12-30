import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { base64url } from "../../../identity/foundation/base64url.js";
import type { PeerKey } from "../../../identity/index.js";
import { setLogSink } from "../../../log.js";
import { SEAL_TICKETS_FEATURE, SEAL_TICKETS_VERSION } from "../../../seal/tickets.js";
import { SocialStoreError, type SocialStoreErrorCode } from "../../../social/core/store-error.js";
import { settleScenario } from "../../../testing/peer/scenario.js";
import { cast } from "../../../testing/peer/cast.js";
import { buildAddressWorld, buildWorld } from "../../../testing/peer/world.js";
import { ciphertextFromSealed, type PeerChatOptions } from "../../chat.js";
import { decodeWire, encodeWire } from "../relay/session.js";
import { MLS_KIND } from "../sealed/service.js";
import { writeChatHistory } from "./records.js";
import { encode, id, pairThread, textContent } from "./content.js";
import { createChat } from "./service.js";

const worlds: { peers: Record<string, { close(): Promise<void> }> }[] = [];
afterEach(async () => {
  for (const { peers } of worlds.splice(0)) await Promise.all(Object.values(peers).map((peer) => peer.close()));
  setLogSink(undefined);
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
