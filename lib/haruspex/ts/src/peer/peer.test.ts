import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { cast, castSigner, createSeqIds } from "../testing/peer/cast.js";
import { buildWorld, countingTransport } from "../testing/peer/world.js";
import { createPeer, createPeerSocialSnapshot } from "./peer.js";
import { createPeerCoreStore } from "./core/ids.js";
import { createMemorySocialStore } from "../social/store/memory.js";
import { createIndexedDbSocialStore } from "../social/store/idb.js";
import { filterFriendRequests, ignoreFriendRequests } from "../panel/view-models/friend-requests.js";
import { ciphertextFromSealed } from "./chat.js";
import type { AppRegistration } from "./apps.js";

/** one short retry, then the old daily fallback. */
const every = (ms: number) => ({ steps: [ms], phases: [], then: 86_400_000 });

it("seeds an app-owned social store for the peer core", async () => {
  const { clock, peers, network } = buildWorld(["sluggo"]);
  const { key, card } = cast.nancy;
  const peer = createPeer({
    identity: { key, card },
    clock,
    ids: createSeqIds("app-owned-store"),
    store: createMemorySocialStore(createPeerSocialSnapshot(key)),
    transport: network.transportFor(key),
    signer: castSigner("nancy"),
  });

  expect(await peer.addFriend(peers.sluggo.key)).toEqual({ ok: true });
  await network.settle();
  expect((await peers.sluggo.snapshot()).requests.pendingCount).toBe(1);
  await peer.close();
});

it("accepts a bare friend link and stores the canonical peer key", async () => {
  const { peers, network } = buildWorld(["nancy", "sluggo"]);
  const { nancy, sluggo } = peers;
  try {
    const bare = sluggo.key.slice("ed25519-v1:".length).toUpperCase();
    expect(await nancy.addFriend(` ${bare} `)).toEqual({ ok: true });
    await network.settle();
    expect((await sluggo.snapshot()).requests.pendingCount).toBe(1);
    expect((await nancy.snapshot()).attempts[sluggo.key]).toMatchObject({ state: "pending" });
    expect((await nancy.outbox.list({ kind: "friend-request" })).items[0].target).toBe(sluggo.key);
  } finally {
    await nancy.close();
    await sluggo.close();
  }
});

it("persists the friend request and its retry together in IndexedDB, and cancels both", async () => {
  const { clock, network, peers } = buildWorld(["sluggo"]);
  const { key, card } = cast.nancy;
  const options = {
    identity: { key, card }, clock, reachability: "open" as const,
    ids: createSeqIds("idb-outbox"), transport: network.transportFor(key), signer: castSigner("nancy"),
  };
  const open = () => createPeer({ ...options, store: createIndexedDbSocialStore("peer-outbox", createPeerSocialSnapshot(key)) });
  const peer = open();
  network.setOnline(cast.sluggo.key, false);
  try {
    expect(await peer.addFriend(cast.sluggo.key)).toEqual({ ok: true });
  } finally {
    await peer.close();
    await peers.sluggo.close();
  }
  const reopened = open();
  try {
    const [item] = (await reopened.outbox.list({ kind: "friend-request", status: "waiting" })).items;
    expect(item).toMatchObject({ target: cast.sluggo.key, nextAttemptAt: clock.now() + 30_000 });
    expect((await reopened.snapshot()).requests.outgoing).toMatchObject([{ id: item.id, status: "pending" }]);
    expect(await reopened.outbox.cancel(item.id)).toMatchObject({ ok: true, value: { status: "cancelled" } });
    expect((await reopened.snapshot()).requests.outgoing).toEqual([]);
  } finally {
    await reopened.close();
  }
});

it("reopens interrupted and offline IndexedDB outbox sends and retains failures in the inbox", async () => {
  const { clock, network, peers } = buildWorld(["sluggo"]);
  const { key, card } = cast.nancy;
  const options = {
    identity: { key, card }, clock, ids: createSeqIds("idb-restart"),
    transport: network.transportFor(key), signer: castSigner("nancy"),
  };
  const open = () => createPeer({
    ...options, store: createIndexedDbSocialStore("peer-outbox-restart", createPeerSocialSnapshot(key)),
  });
  let started = () => {};
  const sending = new Promise<void>((resolve) => { started = resolve; });
  const peer = open();
  peer.registerOutboxKind("app", { send: () => { started(); return new Promise(() => {}); }, maxAttempts: 1 });
  const pending = peer.outbox.enqueue({ id: "interrupted", kind: "app", target: cast.sluggo.key, payloadRef: "payload" });
  await sending;
  await peer.close();
  expect(await pending).toMatchObject({ ok: true, value: { status: "pending", attempts: 1 } });

  const offline = open();
  try {
    await offline.idle();
    expect(await offline.outbox.list()).toMatchObject({ items: [{ id: "interrupted", status: "pending", attempts: 1 }] });
    offline.registerOutboxKind("app", { send: () => ({ status: "retry", reason: "offline" }) });
    await offline.idle();
    expect(await offline.outbox.list()).toMatchObject({ items: [{ id: "interrupted", status: "waiting", attempts: 2 }] });
  } finally { await offline.close(); }

  const reopened = open();
  try {
    reopened.registerOutboxKind("app", { send: () => ({ status: "accepted" }) });
    await reopened.idle();
    expect(await reopened.outbox.list()).toMatchObject({ items: [{ id: "interrupted", status: "delivered" }] });
    reopened.registerOutboxKind("failure", { maxAttempts: 1, send: () => ({ status: "retry", reason: "offline" }) });
    expect(await reopened.outbox.enqueue({ id: "failed", kind: "failure", target: cast.sluggo.key, payloadRef: "payload" }))
      .toMatchObject({ ok: true, value: { status: "failed" } });
  } finally { await reopened.close(); }

  const last = open();
  try {
    const failures = last.inbox.list({ kind: "request-failed" });
    await vi.waitFor(() => expect(failures.status()).toBe("idle"));
    expect(failures.items()).toMatchObject([{ id: "request-failed:failed" }]);
  } finally {
    await last.close();
    await peers.sluggo.close();
  }
});

it("resumes offline friend requests, group invites and sealed chat from IndexedDB", async () => {
  const { clock, network, peers } = buildWorld(["sluggo", "fritzi"]);
  const { key, card } = cast.nancy;
  const seal = {
    seal: vi.fn(async (to: typeof key) => [{ to, device: "device", out: 1, sealed: ciphertextFromSealed(new Uint8Array([42])) }]),
    acked: async () => [], open: async () => ({ chats: [], carry: [], taken: true }),
  };
  const carrier = {
    deliver: vi.fn(async () => network.isOnline(cast.sluggo.key)
      ? { ok: true, receipt: "delivered" } as const : { ok: false, reason: "offline" } as const),
  };
  const options = {
    identity: { key, card }, clock, reachability: "open" as const, ids: createSeqIds("idb-builtins"),
    transport: network.transportFor(key), signer: castSigner("nancy"), chat: { seal, carrier },
  };
  const open = () => createPeer({
    ...options, store: createIndexedDbSocialStore("peer-outbox-builtins", createPeerSocialSnapshot(key)),
  });
  let peer = open();
  try {
    expect(await peer.addFriend(peers.sluggo.key)).toEqual({ ok: true });
    await network.settle();
    const request = (await peers.sluggo.snapshot()).requests.incoming[0];
    expect(await peers.sluggo.respondToRequest(request.id, "accept")).toEqual({ ok: true });
    await network.settle();
    await peer.idle();
    const group = await peer.groups.create("garden");
    const sluggoBare = ` ${peers.sluggo.key.split(":")[1].toUpperCase()} `;
    expect(await peer.chat.open("not-a-key")).toMatchObject({ ok: false });
    const thread = await peer.chat.open(sluggoBare);
    if (!group.ok || !thread.ok) throw new Error("could not create group or chat");
    network.setOnline(peers.sluggo.key, false);
    network.setOnline(peers.fritzi.key, false);
    expect(await peer.addFriend(peers.fritzi.key)).toEqual({ ok: true });
    expect(await peer.groups.invite(group.value, sluggoBare)).toMatchObject({ ok: true, queued: true });
    expect(await peer.chat.send(thread.value, { text: "hello" })).toMatchObject({ ok: true });
    await peer.idle();
    expect((await peer.outbox.list({ status: "waiting" })).items.map((item) => item.kind).sort())
      .toEqual(["chat-message", "friend-request", "group-invite"]);
    await peer.close();

    peer = open();
    await peer.idle();
    expect((await peer.outbox.list({ status: "waiting" })).items).toHaveLength(3);
    network.setOnline(peers.sluggo.key, true);
    network.setOnline(peers.fritzi.key, true);
    await network.settle();
    await peer.idle();
    await network.settle();
    await vi.waitFor(async () => {
      expect((await peer.outbox.list({ kind: "group-invite" })).items[0].status).toBe("delivered");
      expect((await peer.outbox.list({ kind: "chat-message" })).items[0].status).toBe("delivered");
      expect((await peers.fritzi.snapshot()).requests.pendingCount).toBe(1);
    });
    expect(seal.seal).toHaveBeenCalledTimes(1);
    expect(carrier.deliver.mock.calls.length).toBeGreaterThan(1);
  } finally {
    await peer.close();
    await Promise.all(Object.values(peers).map((other) => other.close()));
  }
});

it("pages filtered outbox rows and gives a failed item one manual attempt without rearming", async () => {
  const { peers: { nancy }, clock } = buildWorld(["nancy"]);
  const changed = vi.fn();
  const off = nancy.outbox.subscribe(changed);
  const send = vi.fn(() => ({ status: "retry", reason: "offline" }) as const);
  nancy.registerOutboxKind("custom", { send, schedule: every(2_000), maxAttempts: 2 });
  try {
    const bare = ` ${cast.sluggo.key.split(":")[1].toUpperCase()} `;
    expect(await nancy.outbox.enqueue({ id: "bad", kind: "custom", target: "invalid", payloadRef: "payload" }))
      .toMatchObject({ ok: false, reason: "invalid" });
    expect(await nancy.outbox.enqueue({ id: "a", kind: "custom", target: bare, payloadRef: "payload-a" }))
      .toMatchObject({ ok: true, value: { target: cast.sluggo.key } });
    await nancy.outbox.enqueue({ id: "b", kind: "custom", target: cast.sluggo.key, payloadRef: "payload-b" });
    const first = await nancy.outbox.list({ target: bare, status: "waiting", limit: 1 });
    await expect(nancy.outbox.list({ target: "invalid" })).rejects.toThrow("invalid outbox target");
    expect(first).toMatchObject({ items: [{ id: "a", nextAttemptAt: clock.now() + 2_000 }], next: "a" });
    expect(await nancy.outbox.list({ kind: "custom", after: first.next ?? undefined }))
      .toMatchObject({ items: [{ id: "b" }], next: null });
    clock.advance(2_000);
    await nancy.idle();
    expect(changed).toHaveBeenCalledWith({
      type: "outbox.changed", item: expect.objectContaining({ id: "a", status: "failed", attempts: 2 }),
    });

    off();
    changed.mockClear();
    expect(await nancy.outbox.retry("a")).toMatchObject({
      ok: true, value: { status: "failed", attempts: 3, nextAttemptAt: null },
    });
    clock.advance(30_000);
    await nancy.idle();
    expect(send).toHaveBeenCalledTimes(5);
    expect(changed).not.toHaveBeenCalled();
  } finally {
    off();
    await nancy.close();
  }
});

it("expires an in-flight send even if its handler never settles", async () => {
  const { peers: { nancy }, clock } = buildWorld(["nancy"]);
  let started = () => {};
  const sending = new Promise<void>((resolve) => { started = resolve; });
  nancy.registerOutboxKind("slow", {
    schedule: every(2_000),
    expiresAfter: 3_000,
    async send({ attempts }) {
      if (attempts === 1) return { status: "retry", reason: "offline" };
      started();
      return new Promise(() => {});
    },
  });
  try {
    await nancy.outbox.enqueue({ id: "slow", kind: "slow", target: cast.sluggo.key, payloadRef: "payload" });
    clock.advance(2_000);
    await sending;
    clock.advance(1_000);
    await nancy.idle();
    expect(await nancy.outbox.list({ status: "failed" })).toMatchObject({
      items: [{ id: "slow", attempts: 2, lastError: "expired", nextAttemptAt: null }],
    });
  } finally {
    await nancy.close();
  }
});

it("keeps unreachable request dials within their retry budget after local reconnects", async () => {
  const dials: string[] = [];
  const { peers: { nancy }, clock, network } = buildWorld(["nancy"], transport => countingTransport(transport, dials));
  const targets = [cast.sluggo.key, cast.fritzi.key];
  try {
    for (const target of targets) expect(await nancy.addFriend(target)).toEqual({ ok: true });
    // the first scheduled retry is 30 s after the request; reconnect before it.
    for (let i = 0; i < 2; i++) {
      clock.advance(10_000);
      network.setOnline(nancy.key, false);
      network.setOnline(nancy.key, true);
      await network.settle();
      await nancy.idle();
    }
    const { items } = await nancy.outbox.list({ kind: "friend-request" });
    expect(items).toHaveLength(targets.length);
    expect(items.map(item => item.attempts)).toEqual([1, 1]);
    expect(dials.filter(to => targets.some(target => target === to))).toHaveLength(targets.length);
    clock.advance(10_000);
    await nancy.idle();
    expect(dials.filter(to => targets.some(target => target === to))).toHaveLength(2 * targets.length);
  } finally {
    await nancy.close();
  }
});

it.each([undefined, true])("retries an unreachable item early on local reconnect only with opt-in (%s)", async (optIn) => {
  const { peers: { nancy }, clock, network } = buildWorld(["nancy"]);
  const target = cast.sluggo.key;
  const send = vi.fn(() => ({ status: "retry", reason: "unreachable" }) as const);
  nancy.registerOutboxKind("custom", { send, schedule: every(2_000), retryEarlyAfterUnreachable: optIn });
  try {
    expect(await nancy.outbox.enqueue({ id: "custom", kind: "custom", target, payloadRef: "payload" }))
      .toMatchObject({ ok: true, value: { attempts: 1, nextAttemptAt: clock.now() + 2_000 } });
    network.setOnline(nancy.key, false);
    network.setOnline(nancy.key, true);
    await nancy.idle();
    const afterReconnect = optIn ? 2 : 1;
    expect(send).toHaveBeenCalledTimes(afterReconnect);

    network.setOnline(target, false);
    network.setOnline(target, true);
    await network.settle();
    await nancy.idle();
    expect(send).toHaveBeenCalledTimes(afterReconnect + 1);

    clock.advance(2_000);
    await nancy.idle();
    expect(send).toHaveBeenCalledTimes(afterReconnect + 2);
  } finally {
    await nancy.close();
  }
});

it("keeps other outbox retries on schedule while a send is in flight", async () => {
  const { peers: { nancy }, clock } = buildWorld(["nancy"]);
  let started = () => {};
  const sending = new Promise<void>((resolve) => { started = resolve; });
  nancy.registerOutboxKind("slow", {
    schedule: every(2_000),
    async send({ attempts }) {
      if (attempts === 1) return { status: "retry", reason: "offline" };
      started();
      return new Promise(() => {});
    },
  });
  nancy.registerOutboxKind("fast", {
    schedule: every(3_000),
    send: ({ attempts }) => attempts === 1 ? { status: "retry", reason: "offline" } : { status: "accepted" },
  });
  try {
    for (const kind of ["slow", "fast"]) {
      await nancy.outbox.enqueue({ id: kind, kind, target: cast.sluggo.key, payloadRef: kind });
    }
    clock.advance(2_000);
    await sending;
    clock.advance(1_000);
    await vi.waitFor(async () => {
      expect(await nancy.outbox.list({ kind: "fast" })).toMatchObject({
        items: [{ status: "delivered", attempts: 2 }],
      });
    });
  } finally {
    await nancy.close();
  }
});

it("projects real request details, resolves by id, and preserves person tone across views", async () => {
  const { peers, network } = buildWorld(["nancy", "sluggo"]);
  const { nancy, sluggo } = peers;
  expect(await nancy.addFriend(sluggo.key, "hello sluggo")).toEqual({ ok: true });
  await network.settle();
  const inbox = (await sluggo.snapshot()).requests;
  expect(inbox.pendingCount).toBe(1);
  const [request] = inbox.incoming;
  expect(request).toMatchObject({
    person: { id: nancy.key, name: "nancy", initials: "N", bio: cast.nancy.card.bio, description: "" },
    introduction: "hello sluggo",
    relayed: false,
    status: "pending",
  });

  expect((await nancy.snapshot()).attempts[sluggo.key]).toMatchObject({
    state: "pending", introduction: "hello sluggo",
  });
  expect(await sluggo.respondToRequest(nancy.key, "accept")).toMatchObject({ ok: false, reason: "refused" });
  expect(await sluggo.respondToRequest(request.id, "accept")).toEqual({ ok: true });
  await network.settle();
  const snapshot = await sluggo.snapshot();
  const { id, name, initials, tone, bio } = request.person;
  expect(snapshot.friends.groups[0].friends[0]).toMatchObject({
    person: { id, name, initials, tone, bio, description: cast.nancy.card.bio },
    presence: "online", addedAt: expect.any(Number),
  });
  expect(snapshot.requests).toMatchObject({ pendingCount: 0, incoming: [{ status: "accepted" }] });
  expect((await nancy.snapshot()).attempts[sluggo.key].state).toBe("accepted");
});

it("retries the saved introduction after restart and reads the sender card without a directory", async () => {
  const { clock, peers, network } = buildWorld(["phil"]);
  const { key, card } = cast.sluggo;
  const receiver = createPeer({
    identity: { key, card }, clock, store: createPeerCoreStore(key),
    ids: createSeqIds("receiver"), transport: network.transportFor(key), signer: castSigner("sluggo"),
  });
  network.setOnline(key, false);
  expect(await peers.phil.addFriend(key, "hello from phil")).toEqual({ ok: true });
  await peers.phil.restart();
  network.setOnline(key, true);
  clock.advance(31_000);
  await network.settle();
  expect((await receiver.snapshot()).requests.incoming).toMatchObject([{
    introduction: "hello from phil",
    person: { id: cast.phil.key, name: "phil fumble", initials: "PF" },
  }]);
});

it("notifies once in a tick for local, network and timer changes, and respects cancellation", async () => {
  const { peers, clock, network } = buildWorld(["nancy", "sluggo", "phil"]);
  const { nancy, sluggo, phil } = peers;
  await Promise.all([nancy.idle(), sluggo.idle(), phil.idle()]);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const local = vi.fn();
    const remote = vi.fn();
    nancy.subscribe(local);
    const off = sluggo.subscribe(remote);
    await nancy.addFriend(sluggo.key);
    await nancy.manageFriend(phil.key, "block");
    await network.settle();
    expect(local).not.toHaveBeenCalled();
    expect(remote).not.toHaveBeenCalled();
    await vi.runOnlyPendingTimersAsync();
    expect(local).toHaveBeenCalledTimes(1);
    expect(remote).toHaveBeenCalledTimes(1);
    off();
    clock.advance(61 * 24 * 60 * 60 * 1000);
    await network.settle();
    await nancy.idle();
    await vi.runOnlyPendingTimersAsync();
    expect(local).toHaveBeenCalledTimes(2);
    expect(remote).toHaveBeenCalledTimes(1);
    expect((await nancy.snapshot()).attempts[sluggo.key].state).toBe("expired");
  } finally {
    vi.useRealTimers();
  }
  // the 61-day advance replays about 1,440 hourly resends, each signed and verified.
}, 30_000);

it("notifies app subscribers after commits, not after a refused or replayed registration", async () => {
  const { peers: { nancy } } = buildWorld(["nancy"]);
  await nancy.idle();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const changed = vi.fn();
  const cancel = nancy.subscribe(changed);
  const app = { id: "garden", name: "garden club", description: "seed exchange", icon: "data:image/png;base64,iVBORw0KGgo=" };
  try {
    expect(await nancy.apps.register(app)).toEqual({ ok: true });
    await vi.runOnlyPendingTimersAsync();
    expect(changed).toHaveBeenCalledTimes(1);
    expect(await nancy.apps.register(app)).toEqual({ ok: true });
    expect(await nancy.apps.update(app.id, { description: "x".repeat(141) })).toMatchObject({ reason: "invalid_app" });
    await vi.runOnlyPendingTimersAsync();
    expect(changed).toHaveBeenCalledTimes(1);

    expect(await nancy.apps.update(app.id, { description: " ", icon: null })).toEqual({ ok: true });
    await vi.runOnlyPendingTimersAsync();
    expect(changed).toHaveBeenCalledTimes(2);
    expect(await nancy.apps.list()).toStrictEqual({ ok: true, value: [{ id: app.id, name: app.name, relayUse: "use" }] });
    expect(await nancy.apps.remove(app.id)).toEqual({ ok: true });
    await vi.runOnlyPendingTimersAsync();
    expect(changed).toHaveBeenCalledTimes(3);
  } finally {
    cancel();
    vi.useRealTimers();
    await nancy.close();
  }
});

it("blocks a request without reporting a response to the sender", async () => {
  const { peers, network } = buildWorld(["nancy", "sluggo"]);
  const { nancy, sluggo } = peers;
  await nancy.addFriend(sluggo.key);
  await network.settle();
  const [request] = (await sluggo.snapshot()).requests.incoming;
  for (const action of ["tag", "untag"] as const) {
    expect(await sluggo.manageFriend(nancy.key, action, "family")).toEqual({
      ok: false, reason: "refused", detail: "no such friend",
    });
  }
  expect(await sluggo.respondToRequest(request.id, "block")).toEqual({ ok: true });
  await network.settle();
  const { id, name, initials, tone } = request.person;
  expect((await sluggo.snapshot()).blocked).toEqual([{ id, name, initials, tone, description: "" }]);
  expect((await nancy.snapshot()).requests.outgoing[0].status).toBe("pending");
});

it("keeps invite-only metadata local and out of direct request hints", async () => {
  const { registration } = JSON.parse(readFileSync(
    new URL("../../../rust/fixtures/inbox/app-visibility.json", import.meta.url), "utf8",
  )) as { registration: AppRegistration };
  const { peers: { nancy, sluggo }, network } = buildWorld(["nancy", "sluggo"]);
  const { id, name } = registration;
  const publicApp = { id: "public", name: "public garden" };
  const listedPublic = { ...publicApp, relayUse: "use" };
  try {
    expect(await nancy.apps.register(registration)).toEqual({ ok: true });
    expect(await nancy.apps.register({ id, name })).toEqual({ ok: true }); // startup replay cannot make it public
    expect(await sluggo.apps.register({ id, name })).toEqual({ ok: true });
    for (const peer of [nancy, sluggo]) expect(await peer.apps.register(publicApp)).toEqual({ ok: true });
    expect(await nancy.apps.list()).toEqual({ ok: true, value: [{ ...registration, relayUse: "use" }, listedPublic] });
    await nancy.addFriend(sluggo.key);
    await network.settle();
    expect((await sluggo.snapshot()).requests.incoming[0]?.sharedApps).toEqual({
      apps: [{ app: publicApp.id, name: publicApp.name }], moreCount: 0, claim: "unverified",
    });
    expect(await nancy.apps.update(id, { visibility: "public" })).toEqual({ ok: true });
    expect(await nancy.apps.list()).toEqual({
      ok: true, value: [{ id, name, visibility: "public", relayUse: "use" }, listedPublic],
    });
  } finally {
    await Promise.all([nancy.close(), sluggo.close()]);
  }
});

it("bulk-ignores matching pending requests and cleans resolved history when opened again", async () => {
  const { clock, network, peers } = buildWorld(["nancy", "fritzi", "rollo"]);
  const { key, card } = cast.sluggo;
  const options = {
    identity: { key, card }, clock, store: createPeerCoreStore(key),
    ids: createSeqIds("bulk"), transport: network.transportFor(key), signer: castSigner("sluggo"),
    reachability: "open" as const, limits: { resolvedRequestRetentionDays: 1 },
  };
  let receiver = createPeer(options);
  try {
    for (const [name, sender] of Object.entries(peers)) {
      expect(await sender.addFriend(key, name === "rollo" ? "keep" : "ignore")).toEqual({ ok: true });
    }
    await network.settle();
    const matches = ({ introduction }: { introduction?: string }) => introduction === "ignore";
    expect(await ignoreFriendRequests((await receiver.snapshot()).requests, matches, receiver.respondToRequest))
      .toEqual([{ ok: true }, { ok: true }]);
    expect(await ignoreFriendRequests((await receiver.snapshot()).requests, matches, receiver.respondToRequest)).toEqual([]);
    expect(filterFriendRequests((await receiver.snapshot()).requests, true).incoming).toHaveLength(2);
    await receiver.close();
    clock.advance(2 * 86_400_000);
    receiver = createPeer(options);
    const { requests } = await receiver.snapshot();
    expect(requests.incoming).toMatchObject([{ status: "pending", introduction: "keep" }]);
  } finally {
    await Promise.all([receiver.close(), ...Object.values(peers).map(peer => peer.close())]);
  }
});

it("reports thrown store and transport failures without rejecting the command promise", async () => {
  const { clock, network } = buildWorld([]);
  const { key, card } = cast.nancy;
  const store = createPeerCoreStore(key);
  let unavailable = false;
  const peer = createPeer({
    identity: { key, card },
    clock,
    ids: createSeqIds("errors"),
    store: { begin: () => {
      if (unavailable) throw new Error("store unavailable");
      return store.begin();
    } },
    transport: { ...network.transportFor(key), dial: async () => { throw new Error("dial broke"); } },
    signer: castSigner("nancy"),
  });
  await peer.idle();
  expect(await peer.addFriend(cast.sluggo.key)).toEqual({ ok: false, reason: "failed", detail: "dial broke" });
  unavailable = true;
  expect(await peer.manageFriend(cast.phil.key, "block")).toMatchObject({ ok: false, reason: "failed" });
  await peer.close();
});
