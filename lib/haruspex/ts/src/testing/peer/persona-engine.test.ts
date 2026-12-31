import { expect, it, vi } from "vitest";

import { createMemoryKnockStore } from "../../knock/memory.js";
import type { KnockRecord } from "../../knock/types.js";
import type { PeerKey } from "../../identity/index.js";
import { PeerAdminError, type PeerAdmin } from "../../peer/admin.js";
import type { JoinedApp } from "../../peer/joined-apps/schema.js";
import { cast, createSeqIds } from "./cast.js";
import { createManualClock } from "./clock.js";
import { CHAT_CONTENT_TYPE, type ChatEvent, type StoredChatMessage } from "../../peer/chat.js";
import { start } from "./persona.js";
import { buildAddressWorld } from "./world.js";
import { personaSchema } from "../world/persona.js";
import { personaCommandNames, world as castWorld } from "../world/world.generated.js";

function makePeer() {
  let requests: { id: string; status: string; person: { id: typeof cast.sluggo.key; name: string } }[] = [];
  let nextMessage = 0;
  const stateListeners = new Set<() => void>();
  const chatListeners = new Set<(event: ChatEvent) => void>();
  const messages: StoredChatMessage[] = [];
  const decisions: { id: string; decision: string }[] = [];
  const addFriendCalls: string[] = [];
  const manageFriendCalls: unknown[][] = [];
  const sent: string[] = [];
  const reactions: { thread: string; message: string; key: string; on: boolean }[] = [];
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
      return {
        requests: {
          incoming: requests,
          outgoing: [],
          pendingCount: requests.filter(({ status }) => status === "pending").length,
        },
      };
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
      async react(thread, message, key, on) {
        reactions.push({ thread, message, key, on });
        return { ok: true };
      },
    },
    async respondToRequest(id, decision) {
      decisions.push({ id, decision });
      requests = requests.map((request) => request.id === id ? {
        ...request,
        status: decision === "accept" ? "accepted" : decision === "decline" ? "declined" : "ignored",
      } : request);
      return { ok: true };
    },
    async addFriend(key) {
      addFriendCalls.push(key);
      return { ok: true };
    },
    async manageFriend(key, action, options) {
      manageFriendCalls.push([key, action, options]);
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
    addFriendCalls,
    manageFriendCalls,
    sent,
    reactions,
    profileUpdates,
    get snapshotCount() { return snapshotCount; },
    get historyReads() { return historyReads; },
    addRequest(id: string, name = "sluggo") {
      requests = [...requests, { id, status: "pending", person: { id: cast.sluggo.key, name } }];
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

it("gates admission commands and never echoes a failed invite", async () => {
  const { peer } = makePeer();
  const code = "synthetic-invite-secret";
  const redeem = vi.fn(async () => { throw new Error(code); });
  const knockForApp = vi.fn(async () => ({ ok: true as const, value: "request" }));
  const bot = start({
    ...peer,
    invites: { redeem },
    access: { knockForApp, respondToKnock: vi.fn(), leaveApp: vi.fn() },
  }, persona({ chat: {
    behavior: "noReply", commands: { scope: "owner", enabled: ["/redeem-invite", "/ask-access"] },
  } }), createManualClock(), createSeqIds("admission"), { owner: cast.sluggo.key });
  const args = `${cast.fritzi.key} wall`;
  try {
    expect(await bot.runCommand(cast.nancy.key, `/redeem-invite ${args} ${code}`)).toContain("won't run");
    expect(await bot.runCommand(cast.nancy.key, `/ask-access ${args}`)).toContain("won't run");
    expect(redeem).not.toHaveBeenCalled();
    expect(knockForApp).not.toHaveBeenCalled();
    expect(await bot.runCommand(cast.sluggo.key, `/redeem-invite ${args} ${code}`))
      .toBe("okay i couldn't redeem that invite.");
    expect(redeem).toHaveBeenCalledWith({ authority: cast.fritzi.key, resource: "wall", code });
    expect(await bot.runCommand(cast.sluggo.key, `/ask-access ${args}`)).toBe("okay i asked for app access.");
    expect(knockForApp).toHaveBeenCalledWith("wall", cast.fritzi.key, { kind: "resource", resourceId: "wall" });
  } finally {
    await bot.close();
  }
});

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

it("waits replyAfterMs on its clock before answering a chat, and drops the wait when closed", async () => {
  const fake = makePeer();
  const clock = createManualClock();
  const options = { replyAfterMs: 1_200 };
  const handle = start(fake.peer, persona({ chat: { behavior: "reply", replies: ["later"] } }), clock, createSeqIds("persona-wait"), options);
  fake.message("hello");
  clock.advance(1_199);
  expect(fake.sent).toEqual([]);
  clock.advance(1);
  await vi.waitFor(() => expect(fake.sent).toEqual(["later"]));
  fake.message("again");
  await handle.close();
  clock.advance(1_200);
  expect(fake.sent).toEqual(["later"]);
});

it("cycles through configured replies identically across runs", async () => {
  async function runCycle() {
    const fake = makePeer();
    const handle = start(fake.peer, persona({
      chat: { behavior: "cycle", replies: ["first", "second"], reactions: ["💛"] },
    }), createManualClock(), createSeqIds("persona-cycle"));
    for (const [index, expected] of ["first", "second"].entries()) {
      fake.message("hello");
      await vi.waitFor(() => expect(fake.sent).toHaveLength(index + 1));
      await vi.waitFor(() => expect(fake.sent.at(-1)).toBe(expected));
    }
    fake.message("hello");
    await vi.waitFor(() => expect(fake.reactions).toEqual([{ thread: "thread", message: "message-3", key: "💛", on: true }]));
    await handle.close();
    return [...fake.sent, ...fake.reactions.map(({ key }) => key)];
  }

  expect(await runCycle()).toEqual(["first", "second", "💛"]);
  expect(await runCycle()).toEqual(["first", "second", "💛"]);
});

it("matches reply triggers exactly", async () => {
  const fake = makePeer();
  const handle = start(fake.peer, persona({
    chat: { behavior: "noReply", triggers: [{ phrase: "hello there", match: "exact", reply: "exact match" }] },
  }), createManualClock(), createSeqIds("persona-trigger"));
  fake.message("hello there!");
  await vi.waitFor(() => expect(fake.historyReads).toBe(1));
  expect(fake.sent).toEqual([]);
  fake.message("hello there");
  await vi.waitFor(() => expect(fake.historyReads).toBe(2));
  await vi.waitFor(() => expect(fake.sent).toEqual(["exact match"]));
  await handle.close();
});

it("matches word triggers without matching part of a word", async () => {
  const fake = makePeer();
  const handle = start(fake.peer, persona({
    chat: {
      behavior: "noReply",
      triggers: [{ phrase: "hello", match: "word", reply: "whole word" }],
    },
  }), createManualClock(), createSeqIds("persona-word-trigger"));
  fake.message("say HELLO, please");
  await vi.waitFor(() => expect(fake.sent).toEqual(["whole word"]));
  fake.message("say helpful please");
  await vi.waitFor(() => expect(fake.historyReads).toBe(2));
  expect(fake.sent).toEqual(["whole word"]);
  await handle.close();
});

it("treats help as a default whole-word trigger for every persona", async () => {
  const fake = makePeer();
  const handle = start(fake.peer, persona({
    chat: { behavior: "noReply", commands: { scope: "anyone", enabled: ["/help"] } },
  }), createManualClock(), createSeqIds("persona-default-help"));
  fake.message("could you help me?");
  await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
  expect(fake.sent[0]).toContain("i understand: /help");
  fake.message("helpful people");
  await vi.waitFor(() => expect(fake.historyReads).toBe(2));
  expect(fake.sent).toHaveLength(1);
  await handle.close();
});

it("reacts to the triggering message with configured emoji", async () => {
  const fake = makePeer();
  const handle = start(fake.peer, persona({
    chat: {
      behavior: "emoji",
      reactions: ["💛"],
      triggers: [{ phrase: "exact trigger", match: "exact", reaction: "💚" }],
    },
  }), createManualClock(), createSeqIds("persona-reaction"));
  fake.message("exact trigger");
  await vi.waitFor(() => expect(fake.reactions).toEqual([{ thread: "thread", message: "message-1", key: "💚", on: true }]));
  fake.message("ordinary message");
  await vi.waitFor(() => expect(fake.reactions).toEqual([
    { thread: "thread", message: "message-1", key: "💚", on: true },
    { thread: "thread", message: "message-2", key: "💛", on: true },
  ]));
  expect(fake.sent).toEqual([]);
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
  expect(fake.sent[0]).toContain("painting is not available yet");
  await handle.close();
});

it("refuses owner-scoped commands unless the injected owner matches", async () => {
  const fake = makePeer();
  const handle = start(fake.peer, persona({
    chat: { behavior: "noReply", commands: { scope: "owner", enabled: ["/help"] } },
  }), createManualClock(), createSeqIds("persona-owner"), { owner: cast.fritzi.key });
  fake.message("/help");
  await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
  expect(fake.sent[0]).toContain("i can't verify who the admin is, so i won't run that command.");
  expect(fake.sent[0]).toContain(cast.sluggo.key);
  expect(fake.sent[0]).toContain("start the cast with OWNER=<your key>");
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
  expect(fake.sent[0]).toContain("i can't verify who the admin is, so i won't run that command.");
  expect(fake.sent[0]).toContain(cast.sluggo.key);
  expect(fake.sent[0]).toContain("start the cast with OWNER=<your key>");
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

it("runs every shared roster, request and director command through the persona engine", async () => {
  const source = makePeer();
  const target = makePeer();
  const owner = cast.sluggo.key;
  const roster = [
    { name: "nancy", key: cast.nancy.key, persona: persona({
      friendRequest: { answer: "never" },
      chat: { behavior: "noReply", commands: { scope: "owner", enabled: [...personaCommandNames] } },
    }) },
    { name: "sluggo", key: cast.sluggo.key, persona: persona({
      friendRequest: { answer: "delayed", decision: "decline", after: "30s" },
      chat: { behavior: "emoji", reactions: ["heart"], commands: { scope: "owner", enabled: [...personaCommandNames] } },
    }) },
    { name: "fritzi", key: ` ${cast.fritzi.key.split(":")[1].toUpperCase()} `, persona: persona({
      friendRequest: { answer: "never" },
      chat: { behavior: "cycle", replies: ["hi"], reactions: ["heart"], commands: { scope: "owner", enabled: ["/help", "/approve"] } },
    }) },
  ];
  const clock = createManualClock();
  const targetHandle = start(target.peer, roster[2].persona, clock, createSeqIds("directed-fritzi"), { owner, cast: roster });
  const handle = start(source.peer, roster[0].persona, clock, createSeqIds("shared-commands"), {
    owner: ` ${owner.slice("ed25519-v1:".length).toUpperCase()} `,
    cast: roster,
    director: async (author, name, command) =>
      name === "fritzi" ? targetHandle.runCommand(author, command) : undefined,
  });
  const say = async (text: string, expected: string) => {
    source.message(text);
    const replyCount = source.sent.length + 1;
    await vi.waitFor(() => expect(source.sent).toHaveLength(replyCount));
    expect(source.sent.at(-1)).toContain(expected);
  };
  try {
    await say("/who", "fritzi (mode cycle, friend requests never)");
    source.addRequest("nancy-request", "nancy");
    await say("/requests", "pending friend requests: nancy");
    await say("/approve nancy", "approved 1 friend request");
    source.addRequest("first-pending", "nancy");
    source.addRequest("second-pending", "fritzi");
    await say("/approve all", "approved 2 friend requests");
    source.addRequest("decline-nancy", "nancy");
    await say("/decline nancy", "declined 1 friend request");
    source.addRequest("decline-one", "nancy");
    source.addRequest("decline-two", "fritzi");
    await say("/decline all", "declined 2 friend requests");
    await say("/send-request fritzi", "sent a friend request to fritzi");
    await say(`/send-request ${owner.split(":")[1].toUpperCase()}`, `sent a friend request to ${owner}`);
    await say("/unfriend fritzi keep", "i unfriended fritzi.");
    await say("/block sluggo", "i blocked sluggo.");
    await say("/block sluggo now", "i couldn't use /block.");
    expect(source.manageFriendCalls).toEqual([
      [cast.fritzi.key, "remove", "keep-chat"],
      [cast.sluggo.key, "block", undefined],
    ]);
    await say("/accept-next", "accept-next");
    await say("/state", "state: mode noreply, next answer accept");
    await say("/cast nowhere /help", "i don't know that cast member");
    await say("/cast fritzi /mode noreply", "i don't understand that command");
    target.addRequest("directed-request", "nancy");
    await say("/cast fritzi approve all", "fritzi says: hi i approved 1 friend request");
    expect(target.decisions).toEqual([{ id: "directed-request", decision: "accept" }]);
    expect(source.addFriendCalls).toEqual([cast.fritzi.key, owner]);
  } finally {
    await handle.close();
    await targetHandle.close();
  }
});

// the twin of rust's `host_answers_app_asks_by_name_without_an_admin_writer`: the fixture resource
// host keeps grants but has no admin dispatch, so the persona answers the app knocks themselves.
// ts `respondToKnock` has no resource grant store yet, so the host answers through the fixture
// host the way the `answerKnock` step does.
it("host answers app asks by name without an admin writer", async () => {
  const world = buildAddressWorld(["nancy", "sluggo", "rollo"], undefined, {
    nancy: { resourcePolicies: { wall: { v: 1, knock: "anyone", memberInvites: false } } },
  }, () => ({ knockStore: createMemoryKnockStore() }));
  const { peers: { nancy, sluggo, rollo }, adapters, network, clock } = world;
  const wall = world.resourceHosts.get("nancy")!;
  const owner = cast.oona.key;
  const personaOf = (name: "nancy" | "sluggo" | "rollo") => personaSchema.parse(castWorld.personas[name]);
  const roster = (["sluggo", "rollo"] as const).map((name) => ({ name, key: cast[name].key, persona: personaOf(name) }));
  const host = start({ ...nancy, access: { ...nancy.access, async respondToKnock(id, decision, options) {
    const row = (await nancy.snapshot()).access.knocksIn.find((knock) => knock.id === id);
    return wall.answer("wall", { decision, ...options }, row?.nodeId as PeerKey | undefined);
  } } }, { ...personaOf("nancy"), friendRequest: undefined }, clock, createSeqIds("app-host-nancy"), { owner, cast: roster });
  try {
    for (const name of ["sluggo", "rollo"] as const) {
      await adapters.nancy.run("addFriend", { to: name });
      await network.settle();
      await adapters[name].run("acceptRequest", { from: "nancy" });
      await network.settle();
      expect(await world.peers[name].access.knockForApp("wall", nancy.key, { kind: "resource", resourceId: "wall" }))
        .toMatchObject({ ok: true });
    }
    await network.settle();
    for (const [text, expected] of [
      ["/deny-access wall rollo", "i denied 1 access request."],
      ["/deny-access wall rollo", "i don't have a matching access request."],
      ["/approve-access wall nobody", "i couldn't find that cast member or peer key."],
      ["/approve-access wall all", "i approved 1 access request."],
      ["/invite-link wall", "i don't manage wall."],
      ["/state", "asks out 0, joined apps none."],
    ]) {
      const reply = await host.runCommand(owner, text);
      expect(reply.endsWith(expected), `${text}: ${reply}`).toBe(true);
    }
    await network.settle();
    const outcome = async (peer: typeof sluggo) => (await peer.snapshot()).access.knocksOut.map(({ status }) => status);
    expect(await outcome(sluggo)).toEqual(["accepted"]);
    expect(await outcome(rollo)).toEqual(["denied"]);
  } finally {
    await host.close();
    await Promise.all([nancy.close(), sluggo.close(), rollo.close()]);
  }
});

it("decides asks, makes invite links and removes members through the app admin", async () => {
  const { peer } = makePeer();
  const decide = vi.fn(async () => undefined);
  const generate = vi.fn(async () => ["word-code"]);
  const remove = vi.fn(async (id: string) => {
    if (id === "root") throw new PeerAdminError("root_protected", "root is structural");
  });
  const request = (id: string, name: string, nodeId: string) =>
    ({ id, name, nodeId, message: "", status: "pending" as const, createdAt: 1 });
  const admin = {
    requests: { list: async () => [request("r1", "yard 01", cast.sluggo.key), request("r2", "fritzi", cast.fritzi.key)], decide },
    invites: { generate },
    members: { list: async () => [
      { id: "root", name: "oona", role: "root", status: "active" },
      { id: "m1", name: "yard 01", role: "viewer", status: "active" },
    ], remove },
  } as unknown as PeerAdmin;
  const leaveApp = vi.fn(async () => ({ ok: true as const }));
  const bot = start({
    ...peer,
    admin: async ({ id }) => id === "wall" ? admin : Promise.reject(new PeerAdminError("not_admin", "not admin")),
    access: { knockForApp: vi.fn(), respondToKnock: vi.fn(), leaveApp },
    snapshot: async () => ({
      ...await peer.snapshot(),
      access: { knocksIn: [], knocksOut: [{ status: "pending" }, { status: "accepted" }] as KnockRecord[],
        joinedApps: ["wall", "necropolis", "wall"].map((app) => ({ app })) as JoinedApp[] },
    }),
  }, persona({ chat: { behavior: "noReply", commands: { scope: "owner", enabled: [...personaCommandNames] } } }),
  createManualClock(), createSeqIds("app-admin"), { owner: cast.oona.key });
  try {
    for (const [text, expected] of [
      ["/approve-access wall yard-01 member", "i approved 1 access request."],
      ["/deny-access wall all", "i denied 2 access requests."],
      ["/approve-access wall all owner", "i couldn't use that role."],
      ["/invite-link wall 3 member", `send this to a bot: /redeem-invite ${cast.nancy.key} wall word-code`],
      ["/invite-link wall x", "i couldn't use that invite count."],
      ["/invite-link elsewhere", "i don't manage elsewhere."],
      ["/remove-member wall yard-01", "i removed yard-01 from wall."],
      ["/remove-member wall oona", "i can't remove oona from wall."],
      ["/remove-member wall nobody", "i couldn't find that member."],
      [`/leave-app ${cast.fritzi.key} wall`, "i left wall."],
      ["/leave-app nowhere wall", "i couldn't find that app host."],
      ["/state", "state: mode noreply, next answer none, pending incoming 0, outgoing 0, asks out 1, joined apps necropolis, wall."],
    ]) {
      expect(await bot.runCommand(cast.oona.key, text), text).toBe(`okay ${expected}`);
    }
    expect(decide.mock.calls).toEqual([
      ["r1", { kind: "accept", role: "member" }], ["r1", { kind: "deny" }], ["r2", { kind: "deny" }],
    ]);
    expect(generate).toHaveBeenCalledWith({ role: "member", count: 1, expiresHours: 24, uses: 3 });
    expect(remove.mock.calls).toEqual([["m1"], ["root"]]);
    expect(leaveApp).toHaveBeenCalledWith(cast.fritzi.key, "wall");
  } finally {
    await bot.close();
  }
});
