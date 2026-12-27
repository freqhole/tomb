import { expect, it, vi } from "vitest";

import { cast, createSeqIds } from "./cast.js";
import { createManualClock } from "./clock.js";
import { CHAT_CONTENT_TYPE, type ChatEvent, type StoredChatMessage } from "../../peer/chat.js";
import { start } from "./persona.js";
import { personaSchema } from "../../peer/bootstrap/world/persona.js";

function makePeer() {
  let requests: { id: string; status: string }[] = [];
  let nextMessage = 0;
  const stateListeners = new Set<() => void>();
  const chatListeners = new Set<(event: ChatEvent) => void>();
  const messages: StoredChatMessage[] = [];
  const decisions: { id: string; decision: string }[] = [];
  const sent: string[] = [];
  const profileUpdates: Parameters<NonNullable<Parameters<typeof start>[0]["profile"]["update"]>>[0][] = [];
  let historyReads = 0;
  let snapshotCount = 0;
  const peer: Parameters<typeof start>[0] = {
    key: cast.nancy.key,
    subscribe(listener) {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
    async snapshot() {
      snapshotCount++;
      return { requests: { incoming: requests } };
    },
    chat: {
      subscribe(listener) {
        chatListeners.add(listener);
        return () => chatListeners.delete(listener);
      },
      messages() {
        return {
          before: async () => {
            historyReads++;
            return { items: [...messages].reverse() };
          },
          after: async () => ({ items: messages }),
        };
      },
      async send(_thread, { text }) {
        sent.push(text);
        return { ok: true, value: `sent-${sent.length}` };
      },
    },
    async respondToRequest(id, decision) {
      decisions.push({ id, decision });
      requests = requests.map((request) => request.id === id ? { ...request, status: "accepted" } : request);
      return { ok: true };
    },
    profile: {
      async update(patch) {
        profileUpdates.push(patch);
        return { ok: true };
      },
    },
  };
  return {
    peer,
    decisions,
    sent,
    profileUpdates,
    get snapshotCount() { return snapshotCount; },
    get historyReads() { return historyReads; },
    addRequest(id: string) {
      requests = [...requests, { id, status: "pending" }];
      for (const listener of stateListeners) listener();
    },
    message(text: string, author = cast.sluggo.key) {
      const id = `message-${++nextMessage}`;
      messages.push({
        id,
        threadId: "thread",
        author,
        sentAt: nextMessage,
        text,
        contentType: CHAT_CONTENT_TYPE,
      });
      for (const listener of chatListeners) listener({ type: "chat.message", thread: "thread", message: id });
    },
  };
}

const persona = (value: unknown) => personaSchema.parse(value);

it("runs app-use actions through injected app handlers on the clock", async () => {
  const fake = makePeer();
  const clock = createManualClock();
  const paint = vi.fn();
  const handle = start(fake.peer, persona({
    appUse: [{ app: "necropolis", action: "paint", every: "5m" }],
  }), clock, createSeqIds("persona-app-use"), {
    appActions: { necropolis: { paint } },
  });
  expect(paint).not.toHaveBeenCalled();
  clock.advance(5 * 60_000);
  await vi.waitFor(() => expect(paint).toHaveBeenCalledWith({}));
  clock.advance(5 * 60_000);
  await vi.waitFor(() => expect(paint).toHaveBeenCalledTimes(2));
  await handle.close();
  clock.advance(5 * 60_000);
  expect(paint).toHaveBeenCalledTimes(2);
});

it("skips app use without a host and rejects an incomplete host action map", async () => {
  const fake = makePeer();
  const clock = createManualClock();
  const behavior = persona({ appUse: [{ app: "necropolis", action: "paint", every: "5m" }] });
  const handle = start(fake.peer, behavior, clock, createSeqIds("no-app-host"));
  expect(clock.pendingCount()).toBe(0);
  clock.advance(5 * 60_000);
  await handle.close();
  expect(clock.pendingCount()).toBe(0);
  expect(() => start(fake.peer, behavior, clock, createSeqIds("missing-app-action"), {
    appActions: {},
  })).toThrow("unknown persona app action: necropolis.paint");
});

it.each(["accept", "decline"] as const)("answers a delayed %s request only after clock advance", async (decision) => {
  const fake = makePeer();
  const clock = createManualClock();
  const handle = start(fake.peer, persona({
    friendRequest: { answer: "delayed", decision, after: "10s" },
  }), clock, createSeqIds("persona-delayed"));
  try {
    fake.addRequest("request-1");
    await vi.waitFor(() => expect(clock.pendingCount()).toBe(1));
    expect(fake.decisions).toEqual([]);
    clock.advance(9_999);
    expect(fake.decisions).toEqual([]);
    clock.advance(1);
    await vi.waitFor(() => expect(fake.decisions).toEqual([{ id: "request-1", decision }]));
  } finally {
    await handle.close();
  }
});

it("leaves never-answer requests pending", async () => {
  const fake = makePeer();
  const handle = start(fake.peer, persona({ friendRequest: { answer: "never" } }),
    createManualClock(), createSeqIds("persona-never"));
  fake.addRequest("request-pending");
  await vi.waitFor(() => expect(fake.snapshotCount).toBeGreaterThan(0));
  await handle.close();
  expect(fake.decisions).toEqual([]);
});

it("cancels delayed answers when closed", async () => {
  const fake = makePeer();
  const clock = createManualClock();
  const handle = start(fake.peer, persona({
    friendRequest: { answer: "delayed", decision: "accept", after: "1s" },
  }), clock, createSeqIds("persona-close"));
  fake.addRequest("request-closed");
  await vi.waitFor(() => expect(clock.pendingCount()).toBe(1));
  await handle.close();
  clock.advance(1_000);
  expect(fake.decisions).toEqual([]);
});

it("cycles through configured replies identically across runs", async () => {
  async function runCycle() {
    const fake = makePeer();
    const handle = start(fake.peer, persona({
      chat: { behavior: "cycle", replies: ["first", "second"], reactions: ["💛"] },
    }), createManualClock(), createSeqIds("persona-cycle"));
    for (const [index, expected] of ["first", "second", "💛"].entries()) {
      fake.message("hello");
      await vi.waitFor(() => expect(fake.sent).toHaveLength(index + 1));
      await vi.waitFor(() => expect(fake.sent.at(-1)).toBe(expected));
    }
    await handle.close();
    return fake.sent;
  }

  expect(await runCycle()).toEqual(["first", "second", "💛"]);
  expect(await runCycle()).toEqual(["first", "second", "💛"]);
});

it("matches reply triggers exactly", async () => {
  const fake = makePeer();
  const handle = start(fake.peer, persona({
    chat: { behavior: "noReply", triggers: [{ phrase: "hello there", reply: "exact match" }] },
  }), createManualClock(), createSeqIds("persona-trigger"));
  fake.message("hello there!");
  await vi.waitFor(() => expect(fake.historyReads).toBe(1));
  expect(fake.sent).toEqual([]);
  fake.message("hello there");
  await vi.waitFor(() => expect(fake.historyReads).toBe(2));
  await vi.waitFor(() => expect(fake.sent).toEqual(["exact match"]));
  await handle.close();
});

it("sends configured emoji and reaction-trigger values as plain chat text", async () => {
  const fake = makePeer();
  const handle = start(fake.peer, persona({
    chat: {
      behavior: "emoji",
      reactions: ["💛"],
      triggers: [{ phrase: "exact trigger", reaction: "💚" }],
    },
  }), createManualClock(), createSeqIds("persona-reaction"));
  fake.message("exact trigger");
  await vi.waitFor(() => expect(fake.sent).toEqual(["💚"]));
  fake.message("ordinary message");
  await vi.waitFor(() => expect(fake.sent).toEqual(["💚", "💛"]));
  await handle.close();
});

it("confirms enabled commands and refuses unknown or non-whitelisted commands in persona", async () => {
  const fake = makePeer();
  const handle = start(fake.peer, persona({
    chat: {
      behavior: "noReply",
      replies: undefined,
      commands: { scope: "anyone", enabled: ["/help"] },
    },
  }), createManualClock(), createSeqIds("persona-commands"));
  fake.message("/help");
  await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
  expect(fake.sent[0]).toContain("/help");
  fake.message("/status hidden");
  await vi.waitFor(() => expect(fake.sent).toHaveLength(2));
  expect(fake.sent[1]).toContain("i don't understand that command.");
  fake.message("/unknown");
  await vi.waitFor(() => expect(fake.sent).toHaveLength(3));
  expect(fake.sent[2]).toContain("i don't understand that command.");
  await handle.close();
});

it("calls only injected app actions for paint and share commands", async () => {
  const fake = makePeer();
  const paint = vi.fn();
  const share = vi.fn();
  const handle = start(fake.peer, persona({
    chat: { behavior: "noReply", commands: { scope: "anyone", enabled: ["/paint", "/share-wall"] } },
  }), createManualClock(), createSeqIds("persona-app-commands"), {
    appActions: { necropolis: { paint, share } },
  });
  fake.message("/paint sunset");
  await vi.waitFor(() => expect(paint).toHaveBeenCalledWith({ name: "sunset" }));
  fake.message("/share-wall");
  await vi.waitFor(() => expect(share).toHaveBeenCalledWith({}));
  await handle.close();
});

it("refuses a whitelisted app command when its host action is missing", async () => {
  const fake = makePeer();
  const handle = start(fake.peer, persona({
    chat: { behavior: "noReply", commands: { scope: "anyone", enabled: ["/paint"] } },
  }), createManualClock(), createSeqIds("persona-missing-action"));
  fake.message("/paint sunset");
  await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
  expect(fake.sent[0]).toContain("i can't use that paint action");
  await handle.close();
});

it("refuses owner-scoped commands unless the injected owner matches", async () => {
  const fake = makePeer();
  const handle = start(fake.peer, persona({
    chat: { behavior: "noReply", commands: { scope: "owner", enabled: ["/help"] } },
  }), createManualClock(), createSeqIds("persona-owner"), { owner: cast.fritzi.key });
  fake.message("/help");
  await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
  expect(fake.sent[0]).toContain("i can't verify who owns me");
  fake.message("/help", cast.fritzi.key);
  await vi.waitFor(() => expect(fake.sent).toHaveLength(2));
  expect(fake.sent[1]).toContain("i understand: /help");
  await handle.close();
});

it("refuses owner-scoped commands when no owner was injected", async () => {
  const fake = makePeer();
  const handle = start(fake.peer, persona({
    chat: { behavior: "noReply", commands: { scope: "owner", enabled: ["/help"] } },
  }), createManualClock(), createSeqIds("persona-no-owner"));
  fake.message("/help");
  await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
  expect(fake.sent[0]).toContain("i can't verify who owns me");
  await handle.close();
});

it("uses injected host controls and clock for offline and online commands", async () => {
  const fake = makePeer();
  const clock = createManualClock();
  const pause = vi.fn(async () => {});
  const resume = vi.fn(async () => {});
  const handle = start(fake.peer, persona({
    chat: { behavior: "noReply", commands: { scope: "anyone", enabled: ["/offline", "/online"] } },
  }), clock, createSeqIds("persona-host"), { hostControls: { pause, resume } });
  fake.message("/offline 2s");
  await vi.waitFor(() => expect(pause).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(clock.pendingCount()).toBe(1));
  clock.advance(2_000);
  await vi.waitFor(() => expect(resume).toHaveBeenCalledOnce());
  fake.message("/offline 3s");
  await vi.waitFor(() => expect(pause).toHaveBeenCalledTimes(2));
  fake.message("/online");
  await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(2));
  clock.advance(3_000);
  expect(resume).toHaveBeenCalledTimes(2);
  await handle.close();
});

it("refuses offline commands without host controls", async () => {
  const fake = makePeer();
  const handle = start(fake.peer, persona({
    chat: { behavior: "noReply", commands: { scope: "anyone", enabled: ["/offline"] } },
  }), createManualClock(), createSeqIds("persona-no-host"));
  fake.message("/offline 2s");
  await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
  expect(fake.sent[0]).toContain("my host can't pause me");
  await handle.close();
});

it.each([
  ["/accept-next", "accept"],
  ["/decline-next", "decline"],
] as const)("applies %s to the next friend request", async (command, decision) => {
  const fake = makePeer();
  const handle = start(fake.peer, persona({
    friendRequest: { answer: "never" },
    chat: { behavior: "noReply", commands: { scope: "anyone", enabled: [command] } },
  }), createManualClock(), createSeqIds(`persona-${command}`));
  fake.message(command);
  await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
  fake.addRequest("command-request");
  await vi.waitFor(() => expect(fake.decisions).toEqual([{ id: "command-request", decision }]));
  await handle.close();
});

it("resets chat mode changes to the parsed persona", async () => {
  const fake = makePeer();
  const handle = start(fake.peer, persona({
    chat: { behavior: "cycle", replies: ["persona reply"], commands: { scope: "anyone", enabled: ["/mode", "/reset"] } },
  }), createManualClock(), createSeqIds("persona-reset"));
  fake.message("/mode noreply");
  await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
  fake.message("not answered");
  await vi.waitFor(() => expect(fake.historyReads).toBe(2));
  expect(fake.sent).toHaveLength(1);
  fake.message("/reset");
  await vi.waitFor(() => expect(fake.sent).toHaveLength(2));
  fake.message("answered after reset");
  await vi.waitFor(() => expect(fake.sent).toEqual([
    expect.stringContaining("i switched to noreply"),
    expect.stringContaining("i'm back to my persona"),
    "persona reply",
  ]));
  await handle.close();
});

it("applies the next-request commands using the injected clock", async () => {
  const fake = makePeer();
  const clock = createManualClock();
  const handle = start(fake.peer, persona({
    friendRequest: { answer: "accept" },
    chat: { behavior: "noReply", commands: { scope: "anyone", enabled: ["/delay"] } },
  }), clock, createSeqIds("persona-delay-command"));
  fake.message("/delay 3s");
  await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
  fake.addRequest("delayed-request");
  await vi.waitFor(() => expect(clock.pendingCount()).toBe(1));
  expect(fake.decisions).toEqual([]);
  clock.advance(3_000);
  await vi.waitFor(() => expect(fake.decisions).toEqual([{ id: "delayed-request", decision: "accept" }]));
  await handle.close();
});

it("updates profile status through the peer facade", async () => {
  const fake = makePeer();
  const handle = start(fake.peer, persona({
    chat: { behavior: "noReply", commands: { scope: "anyone", enabled: ["/status"] } },
  }), createManualClock(), createSeqIds("persona-status-command"));
  fake.message("/status taking a break");
  await vi.waitFor(() => expect(fake.profileUpdates).toEqual([{ status: { text: "taking a break" } }]));
  await handle.close();
});

it("ignores the next request when commanded", async () => {
  const fake = makePeer();
  const handle = start(fake.peer, persona({
    chat: { behavior: "noReply", commands: { scope: "anyone", enabled: ["/ignore-next"] } },
  }), createManualClock(), createSeqIds("persona-ignore-command"));
  fake.message("/ignore-next");
  await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
  fake.addRequest("ignored-request");
  await vi.waitFor(() => expect(fake.decisions).toEqual([{ id: "ignored-request", decision: "ignore" }]));
  await handle.close();
});
