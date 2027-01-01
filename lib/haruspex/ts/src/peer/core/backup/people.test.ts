import { describe, expect, it } from "vitest";
import type { PeerKey } from "../../../identity/index.js";
import { castAddressSigner, castKey } from "../../../testing/peer/cast.js";
import type { CastName } from "../../../testing/peer/types.js";
import { createManualClock } from "../../../testing/peer/clock.js";
import { createLoopbackNetwork } from "../../../testing/peer/loopback.js";
import { createBootstrapTestPorts } from "../../../testing/bootstrap/ports.js";
import type { LocalPeer } from "../../api.js";
import { ciphertextFromSealed, type PeerChatOptions } from "../../chat.js";
import { createBootstrap, type Bootstrap } from "../../bootstrap/bootstrap.js";
import type { SocialStore } from "../../../social/core/contracts.js";
import { readJoinedApps, writeJoinedApp } from "../joined-apps.js";
import { waitingPeople } from "./people.js";
import { openBackup } from "./restore.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** every person on one loopback network, each a bootstrap device with its own history. */
function world() {
  const clock = createManualClock();
  const network = createLoopbackNetwork({ clock });
  const peers: LocalPeer[] = [];
  const stores = new Map<string, () => SocialStore | undefined>();
  const ports = new Map<string, ReturnType<typeof createBootstrapTestPorts>["ports"]>();
  const device = (address: CastName | `nancy.${string}`, chat?: PeerChatOptions) => {
    const test = createBootstrapTestPorts(address, { clock, network, chat });
    stores.set(address, test.social);
    ports.set(address, test.ports);
    return createBootstrap(test.ports);
  };
  /** the same device started again over its kept stores, as after an app restart. */
  async function reopen(address: `nancy.${string}`) {
    const kept = ports.get(address);
    if (!kept) throw new Error(`no device ${address}`);
    const bootstrap = createBootstrap(kept);
    await bootstrap.open();
    return ready(bootstrap);
  }
  async function ready(bootstrap: Bootstrap) {
    const state = bootstrap.state();
    if (state.phase !== "ready") throw new Error(`not ready: ${state.phase}`);
    const peer = state.peer as LocalPeer;
    peers.push(peer);
    return peer;
  }
  async function person(name: CastName) {
    const bootstrap = device(name);
    await bootstrap.open();
    expect(await bootstrap.createIdentity({ name })).toEqual({ ok: true });
    return ready(bootstrap);
  }
  /** lets every peer finish, ticking the clock so a silent stream times out instead of waiting forever. */
  async function settle() {
    for (let round = 0; round < 4; round++) {
      const ticking = setInterval(() => clock.advance(1000), 5);
      try {
        await network.settle();
        await Promise.all(peers.map((peer) => peer.idle()));
      } finally {
        clearInterval(ticking);
      }
    }
    await network.settle();
  }
  const store = (address: string) => {
    const found = stores.get(address)?.();
    if (!found) throw new Error(`no store for ${address}`);
    return found;
  };
  return { clock, network, device, reopen, ready, person, settle, store, peers };
}

type World = ReturnType<typeof world>;

async function befriend(w: World, from: LocalPeer, to: LocalPeer) {
  expect(await from.addFriend(to.key)).toMatchObject({ ok: true });
  await w.settle();
  const request = (await to.snapshot()).requests.incoming.find((item) => item.person.id === from.key && item.status === "pending");
  if (!request) throw new Error("no pending request");
  expect(await to.respondToRequest(request.id, "accept")).toMatchObject({ ok: true });
  await w.settle();
}

const friendKeys = async (peer: LocalPeer) =>
  (await peer.snapshot()).friends.groups.flatMap((group) => group.friends.map((item) => item.person.id)).sort();

/** nancy with `names` as friends and a full file made while they all were. */
async function friendsWith(names: CastName[]) {
  const w = world();
  const phone = await w.person("nancy");
  const others = {} as Record<CastName, LocalPeer>;
  for (const name of names) {
    others[name] = await w.person(name);
    await befriend(w, phone, others[name]);
  }
  expect(await friendKeys(phone)).toEqual(names.map(castKey).sort());
  const file = await phone.backup.exportFile("full");
  if (!file.ok) throw new Error(`export failed: ${file.detail}`);
  return { w, phone, others, file: file.value, code: file.value.recoveryCode! };
}

/** the phone is gone; a fresh laptop restores the file. */
async function restore(w: World, phone: LocalPeer, bytes: Uint8Array, code: string, chat?: PeerChatOptions) {
  w.network.setOnline(phone.key === castKey("nancy") ? castAddressSigner("nancy").key : phone.key, false);
  const laptop = w.device("nancy.laptop", chat);
  await laptop.open();
  expect(await laptop.restoreFile(bytes, code)).toMatchObject({ ok: true });
  return w.ready(laptop);
}

/** sends one raw friend-status request from `from`'s device and returns the reply, if any. */
async function ask(w: World, from: PeerKey, to: PeerKey): Promise<boolean | undefined> {
  const dialed = await w.network.transportFor(from).dial(to);
  if (!dialed.ok) throw new Error(`dial failed: ${dialed.error.kind}`);
  const { stream } = dialed;
  try {
    await stream.send(encoder.encode(JSON.stringify({ type: "haruspex:friend-status-request", v: 1, requestId: "ask-1" })));
    const next = stream.frames()[Symbol.asyncIterator]().next();
    const reply = await Promise.race([next, w.settle().then(() => undefined)]);
    if (!reply || reply.done) return undefined;
    const body = JSON.parse(decoder.decode(reply.value)) as { type: string; stillFriends?: boolean };
    return body.type === "haruspex:friend-status-reply" ? body.stillFriends : undefined;
  } finally {
    stream.close();
  }
}

const encode = (body: unknown) => encoder.encode(JSON.stringify(body));

type Script = { friend?: "yes" | "no" | "forged"; app?: "granted" | "no_access" };

/**
 * stands in for `name` after its peer closed: echoes nancy's recovery as a witness does, then
 * answers the friend-status query or the app host's access check the way `script` says.
 */
function scripted(w: World, name: CastName, script: Script) {
  const nancy = castKey("nancy");
  return w.network.transportFor(castKey(name)).onStream(async (_, stream) => {
    try {
      for await (const frame of stream.frames()) {
        const body = JSON.parse(decoder.decode(frame)) as {
          type: string; identity?: string; ops?: { statement: { kind: string } }[]; requestId?: string; app?: string;
        };
        if (body.type === "haruspex:device-ops" && body.identity === nancy) {
          // the history that leads to the recovery comes first; only the lone recovery op is echoed.
          if (body.ops?.length === 1 && body.ops[0].statement.kind === "recover_key") await stream.send(frame);
          continue;
        }
        if (body.type === "haruspex:friend-status-request" && script.friend) {
          await stream.send(encode({
            type: "haruspex:friend-status-reply", v: 1,
            requestId: script.friend === "forged" ? "not-the-request" : body.requestId,
            stillFriends: script.friend !== "no",
          }));
          return;
        }
        if (body.type === "haruspex:app-access-request" && script.app) {
          await stream.send(encode({
            type: "haruspex:app-access-reply", v: 1, requestId: body.requestId, app: body.app,
            hasAccess: script.app === "granted",
          }));
          return;
        }
        return;
      }
    } finally {
      stream.close();
    }
  });
}

describe("restored friends wait for their own answer", () => {
  it("drops a friend that answers no, and keeps waiting on a forged yes", async () => {
    const { w, phone, others, file, code } = await friendsWith(["rollo", "sluggo"]);
    await others.rollo.close();
    await others.sluggo.close();
    scripted(w, "rollo", { friend: "no" });
    scripted(w, "sluggo", { friend: "forged" });
    const laptop = await restore(w, phone, file.bytes, code);
    await w.settle();
    expect(await friendKeys(laptop)).toEqual([]);
    expect((await waitingPeople(w.store("nancy.laptop"))).friends).toEqual([castKey("sluggo")]);
    await Promise.all(w.peers.map((peer) => peer.close()));
  });

  it("joins a saved app only on the host's current yes and drops a revoked one", async () => {
    const { w, phone, others, code } = await friendsWith(["rollo", "sluggo"]);
    const nancyStore = w.store("nancy");
    await writeJoinedApp({ store: nancyStore, clock: w.clock }, castKey("rollo"), "garden", true);
    await writeJoinedApp({ store: nancyStore, clock: w.clock }, castKey("sluggo"), "porch", true);
    const file = await phone.backup.exportFile("small");
    if (!file.ok) throw new Error("export failed");
    await others.rollo.close();
    await others.sluggo.close();
    scripted(w, "rollo", { friend: "yes", app: "granted" });
    scripted(w, "sluggo", { friend: "yes", app: "no_access" });
    const laptop = await restore(w, phone, file.value.bytes, code);
    await w.settle();
    expect((await readJoinedApps(w.store("nancy.laptop"))).map(({ authority, app }) => [authority, app]))
      .toEqual([[castKey("rollo"), "garden"]]);
    expect(await waitingPeople(w.store("nancy.laptop"))).toEqual({ friends: [], apps: [] });
    expect(await friendKeys(laptop)).toEqual([castKey("rollo"), castKey("sluggo")].sort());
    await Promise.all(w.peers.map((peer) => peer.close()));
  });

  it("brings back only a current friend; the removed and the blocker stay off", async () => {
    const { w, phone, others, file, code } = await friendsWith(["sluggo", "rollo", "fritzi"]);
    expect(await others.rollo.manageFriend(phone.key, "remove")).toMatchObject({ ok: true });
    expect(await others.fritzi.manageFriend(phone.key, "block")).toMatchObject({ ok: true });
    await w.settle();
    const laptop = await restore(w, phone, file.bytes, code);
    // right after the restore nobody is a friend yet; all three wait.
    await w.settle();
    expect(await friendKeys(laptop)).toEqual([castKey("sluggo")]);
    const waiting = await waitingPeople(w.store("nancy.laptop"));
    expect(waiting.friends).not.toContain(castKey("sluggo"));
    // a removed friend and a blocker look the same from here: each stays silent to a device it
    // no longer takes history from, so its row keeps waiting and grants nothing.
    expect(waiting.friends).toEqual([castKey("rollo"), castKey("fritzi")].sort());
    await Promise.all(w.peers.map((peer) => peer.close()));
  });

  it("keeps an offline friend waiting, carries the row into a new file, and confirms it later", async () => {
    const { w, phone, others, file, code } = await friendsWith(["sluggo"]);
    const sluggo = castAddressSigner("sluggo").key;
    w.network.setOnline(sluggo, false);
    const laptop = await restore(w, phone, file.bytes, code);
    await w.settle();
    expect(await friendKeys(laptop)).toEqual([]);
    expect((await waitingPeople(w.store("nancy.laptop"))).friends).toEqual([castKey("sluggo")]);

    const next = await laptop.backup.exportFile("small");
    if (!next.ok) throw new Error(`export failed: ${next.detail}`);
    const opened = await openBackup(next.value.bytes, next.value.recoveryCode ?? code);
    expect(opened.payload.friends).toEqual([{ peer: castKey("sluggo"), status: "accepted" }]);

    w.network.setOnline(sluggo, true);
    await w.settle();
    expect(await friendKeys(laptop)).toEqual([castKey("sluggo")]);
    expect(await friendKeys(others.sluggo)).toEqual([castKey("nancy")]);
    expect((await waitingPeople(w.store("nancy.laptop"))).friends).toEqual([]);
    await Promise.all(w.peers.map((peer) => peer.close()));
  });

  it("drops a waiting friend for good on a local remove or block; a late yes cannot revive it", async () => {
    const { w, phone, file, code } = await friendsWith(["sluggo", "rollo"]);
    const offline = [castAddressSigner("sluggo").key, castAddressSigner("rollo").key];
    for (const key of offline) w.network.setOnline(key, false);
    const laptop = await restore(w, phone, file.bytes, code);
    await w.settle();
    expect((await waitingPeople(w.store("nancy.laptop"))).friends).toEqual([castKey("sluggo"), castKey("rollo")].sort());
    expect(await laptop.manageFriend(castKey("sluggo"), "remove")).toMatchObject({ ok: true });
    expect(await laptop.manageFriend(castKey("rollo"), "block")).toMatchObject({ ok: true });
    expect((await waitingPeople(w.store("nancy.laptop"))).friends).toEqual([]);
    for (const key of offline) w.network.setOnline(key, true);
    await w.settle();
    expect(await friendKeys(laptop)).toEqual([]);
    // the same file again does not bring a dropped row back.
    expect(await laptop.backup.importFile(file.bytes, code)).toMatchObject({ ok: true });
    await w.settle();
    expect(await friendKeys(laptop)).toEqual([]);
    expect((await waitingPeople(w.store("nancy.laptop"))).friends).toEqual([]);
    await Promise.all(w.peers.map((peer) => peer.close()));
  });

  it("answers the friend-status query only for a verified recovered device, and only about the asker", async () => {
    const { w, phone, others, file, code } = await friendsWith(["sluggo", "rollo"]);
    const stranger = castAddressSigner("nancy.stranger").key;
    const laptopKey = castAddressSigner("nancy.laptop").key;
    const sluggo = castAddressSigner("sluggo").key;
    expect(await ask(w, stranger, sluggo)).toBeUndefined();
    expect(await ask(w, castAddressSigner("nancy").key, sluggo)).toBeUndefined();
    // before the recovery echo, sluggo does not know the laptop: unverified, no answer.
    expect(await ask(w, laptopKey, sluggo)).toBeUndefined();
    await restore(w, phone, file.bytes, code);
    await w.settle();
    expect(await ask(w, laptopKey, sluggo)).toBe(true);
    expect(await others.rollo.manageFriend(castKey("nancy"), "remove")).toMatchObject({ ok: true });
    await w.settle();
    expect(await ask(w, laptopKey, castAddressSigner("rollo").key)).toBe(false);
    await Promise.all(w.peers.map((peer) => peer.close()));
  });
});

/** a chat seal and carrier that only record who anything was sealed for and handed to. */
function recordingChat() {
  const sealed: PeerKey[] = [];
  const carried: PeerKey[] = [];
  const chat: PeerChatOptions = {
    seal: {
      async seal(to) {
        sealed.push(to);
        return [{ to, device: "device", out: sealed.length, sealed: ciphertextFromSealed(Uint8Array.of(1)) }];
      },
      async acked() { return []; },
      async open() { return { chats: [], carry: [], taken: true }; },
    },
    carrier: {
      async deliver(item) {
        carried.push(item.to);
        return { ok: true, receipt: "delivered" };
      },
    },
  };
  return { chat, sealed, carried };
}

async function write(peer: LocalPeer, to: PeerKey, text: string) {
  const opened = await peer.chat.open(to);
  if (!opened.ok) throw new Error(`open failed: ${opened.reason}`);
  const sent = await peer.chat.send(opened.value, { text });
  if (!sent.ok) throw new Error(`send failed: ${sent.reason}`);
  return { thread: opened.value, id: sent.value };
}

async function statusOf(peer: LocalPeer, thread: string, id: string) {
  return (await peer.chat.messages(thread).before(undefined, 50)).items.find((item) => item.id === id)?.status;
}

describe("messages to a waiting friend stay queued until they confirm", () => {
  it("keeps them off the wire across a restart, then sends them once the friend confirms", async () => {
    const { w, phone, file, code } = await friendsWith(["sluggo"]);
    const sluggo = castAddressSigner("sluggo").key;
    w.network.setOnline(sluggo, false);
    const wire = recordingChat();
    const laptop = await restore(w, phone, file.bytes, code, wire.chat);
    await w.settle();
    expect((await laptop.snapshot()).waiting?.friends.map(({ id }) => id)).toEqual([castKey("sluggo")]);
    const first = await write(laptop, castKey("sluggo"), "are you there?");
    await w.settle();
    expect(wire.sealed).toEqual([]);
    expect(wire.carried).toEqual([]);
    expect(await statusOf(laptop, first.thread, first.id)).toBe("pending");
    // a waiting friend never joins the friends list or anything that reads it.
    expect(await friendKeys(laptop)).toEqual([]);

    await laptop.close();
    const again = await w.reopen("nancy.laptop");
    await w.settle();
    expect(await statusOf(again, first.thread, first.id)).toBe("pending");
    expect(wire.sealed).toEqual([]);

    w.network.setOnline(sluggo, true);
    await w.settle();
    expect(await friendKeys(again)).toEqual([castKey("sluggo")]);
    expect((await again.snapshot()).waiting).toBeUndefined();
    expect(wire.sealed).toEqual([castKey("sluggo")]);
    expect(wire.carried).toEqual([castKey("sluggo")]);
    expect(await statusOf(again, first.thread, first.id)).not.toBe("pending");
    await Promise.all(w.peers.map((peer) => peer.close()));
  });

  it("discards them unsent on a no, a local remove or a block, and a late yes does not send them", async () => {
    const { w, phone, others, file, code } = await friendsWith(["sluggo", "rollo", "fritzi"]);
    await others.sluggo.close();
    const keys = (["sluggo", "rollo", "fritzi"] as const).map((name) => castAddressSigner(name).key);
    for (const key of keys) w.network.setOnline(key, false);
    const wire = recordingChat();
    const laptop = await restore(w, phone, file.bytes, code, wire.chat);
    await w.settle();
    const toSluggo = await write(laptop, castKey("sluggo"), "hello sluggo");
    const toRollo = await write(laptop, castKey("rollo"), "hello rollo");
    const toFritzi = await write(laptop, castKey("fritzi"), "hello fritzi");
    await w.settle();

    expect(await laptop.manageFriend(castKey("rollo"), "remove")).toMatchObject({ ok: true });
    expect(await laptop.manageFriend(castKey("fritzi"), "block")).toMatchObject({ ok: true });
    expect(await statusOf(laptop, toRollo.thread, toRollo.id)).toBe("discarded");
    expect(await statusOf(laptop, toFritzi.thread, toFritzi.id)).toBe("discarded");

    scripted(w, "sluggo", { friend: "no" });
    for (const key of keys) w.network.setOnline(key, true);
    await w.settle();
    expect(await statusOf(laptop, toSluggo.thread, toSluggo.id)).toBe("discarded");
    expect((await waitingPeople(w.store("nancy.laptop"))).friends).toEqual([]);
    // rollo and fritzi still count nancy as a friend, yet their yes arrives after the drop.
    expect(await friendKeys(laptop)).toEqual([]);
    expect(wire.sealed).toEqual([]);
    expect(wire.carried).toEqual([]);
    const outbox = await laptop.outbox.list({ kind: "chat-message" });
    expect(outbox.items.map(({ status }) => status)).toEqual(["cancelled", "cancelled", "cancelled"]);
    await Promise.all(w.peers.map((peer) => peer.close()));
  });
});
