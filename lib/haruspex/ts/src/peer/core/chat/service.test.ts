import { afterEach, expect, it } from "vitest";
import { settleScenario } from "../../../testing/peer/scenario.js";
import { buildWorld } from "../../../testing/peer/world.js";
import type { PeerKey } from "../../../identity/index.js";
import { writeChatHistory } from "./records.js";

const worlds: ReturnType<typeof buildWorld>[] = [];
afterEach(async () => {
  for (const { peers } of worlds.splice(0)) await Promise.all(Object.values(peers).map((peer) => peer.close()));
});

async function seeded() {
  const world = buildWorld(["nancy", "sluggo"]);
  worlds.push(world);
  const { nancy, sluggo } = world.peers;
  const seed = (thread: string, at: number, author: PeerKey) => writeChatHistory(world.stores.nancy, {
    thread: { threadId: thread, members: [nancy.key, sluggo.key], createdAt: at },
    messages: [1, 2, 3].map((n) => ({ id: `${thread}-${n}`, author, sentAt: at + n, text: `${thread} ${n}` })),
  });
  await seed("older", 1000, sluggo.key);
  await seed("newer", 2000, sluggo.key);
  return { world, nancy, sluggo };
}

it("lists threads by latest activity and moves the read marker forward only", async () => {
  const { nancy, sluggo } = await seeded();
  const threads = await nancy.chat.threads();
  expect(threads.map(({ id, unread, lastActivityAt }) => ({ id, unread, lastActivityAt }))).toEqual([
    { id: "newer", unread: 3, lastActivityAt: 2003 }, { id: "older", unread: 3, lastActivityAt: 1003 },
  ]);
  expect(threads[0].members).toEqual([sluggo.key]);
  expect(await nancy.chat.markRead("newer", { at: 2002, id: "newer-2" })).toEqual({ ok: true });
  expect(await nancy.chat.markRead("newer", { at: 2001, id: "newer-1" })).toEqual({ ok: true });
  const after = await nancy.snapshot();
  expect(after.chat.threads.find(({ id }) => id === "newer")).toMatchObject({ unread: 1, readUpTo: { at: 2002, id: "newer-2" } });
  expect(after.chat.unreadTotal).toBe(4);
  expect(after.chat.threads[0].members[0]).toMatchObject({ id: sluggo.key });
  expect(await nancy.chat.markRead("missing", { at: 1, id: "x" })).toMatchObject({ ok: false, reason: "not_found" });
});

it("pages history in both directions with a cursor that continues the walk", async () => {
  const { nancy } = await seeded();
  const history = nancy.chat.messages("older");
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
  const { world, nancy, sluggo } = await seeded();
  expect(await nancy.chat.send("older", { text: "x".repeat(4001) }))
    .toMatchObject({ ok: false, reason: "limit_reached", limit: "chatText", max: 4000, current: 4001 });
  expect(await nancy.chat.send("older", { text: "😀".repeat(4000) })).toMatchObject({ ok: false, reason: "unavailable" });
  expect(await nancy.chat.send("older", { text: "  " })).toMatchObject({ ok: false, reason: "invalid_text" });
  expect(await nancy.chat.send("missing", { text: "hi" })).toMatchObject({ ok: false, reason: "not_found" });
  expect(await nancy.chat.open(sluggo.key)).toMatchObject({ ok: false, reason: "not_a_friend" });
  expect(await nancy.addFriend(sluggo.key)).toMatchObject({ ok: true });
  await settleScenario(world.env);
  const request = (await sluggo.snapshot()).requests.incoming[0];
  expect(await sluggo.respondToRequest(request.id, "accept")).toMatchObject({ ok: true });
  await settleScenario(world.env);
  expect(await nancy.chat.open(sluggo.key)).toMatchObject({ ok: false, reason: "unavailable" });
  expect((await nancy.chat.messages("older").before(undefined, 10)).items).toHaveLength(3);
});
