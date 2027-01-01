import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { base64url, fromBase64url } from "../../identity/foundation/base64url.js";
import { inboxDeterministicId, type InboxItemDelivery } from "../../inbox/model.js";
import { inboxDeliveryToWire } from "../../inbox/record.js";
import type { InboxListSource } from "../../inbox/read-model/contracts.js";
import { createSocialInboxStore } from "../../inbox/social-store.js";
import { INBOX_ITEM_KIND } from "../../protocol/client/relay.js";
import type { FeatureMap } from "../../protocol/features.js";
import { canonicalJson } from "../../record/canonical.js";
import { RELAY_ITEMS_FEATURE } from "../../relay/messages.js";
import type { SocialSnapshot } from "../../social/core/contracts.js";
import { RecordIdSchema, UnixMillisSchema } from "../../social/core/primitives.js";
import { createIndexedDbSocialStore } from "../../social/store/idb.js";
import { createLoopbackChannel } from "../../testing/peer/bridge-channel.js";
import { cast } from "../../testing/peer/cast.js";
import { settleScenario } from "../../testing/peer/scenario.js";
import { buildAddressWorld } from "../../testing/peer/world.js";
import type { LocalPeer } from "../api.js";
import { createRemoteNotifications } from "../notifications-remote.js";
import type { ShareDraft } from "../shares.js";
import { peerCoreSnapshot } from "./ids.js";
import { decodeWire, encodeWire, type WireMessage } from "./relay/session.js";
import { answerDirectShare } from "./shares.js";

const fixture = JSON.parse(readFileSync(new URL("../../../../rust/fixtures/peer/shares.json", import.meta.url), "utf8")) as {
  draft: Omit<ShareDraft, "recipients">;
  receive: { sourceItemId: string; ttlMs: number; states: string[] };
  send: { noWire: string; shareLimit: number; tooMany: string; groupUnavailable: string; stranger: string };
};

async function rows(source: InboxListSource) {
  await vi.waitFor(() => expect(source.status()).toBe("idle"));
  return source.items();
}

async function befriend(from: LocalPeer, to: LocalPeer, settle: () => Promise<unknown>) {
  expect(await from.addFriend(to.key)).toMatchObject({ ok: true });
  await settle();
  const request = (await to.snapshot()).requests.incoming.find(({ person }) => person.id === from.key)!;
  expect(await to.respondToRequest(request.id, "accept")).toMatchObject({ ok: true });
  await settle();
}

it.each(["unconfirmed", "throws", "no_access"] as const)(
  "returns the correct app-added refusal when access is %s", async (status) => {
    const item: InboxItemDelivery = {
      sourceItemId: RecordIdSchema.parse("notice"), kind: "app-added", app: "wall",
      from: cast.sluggo.key, to: [cast.nancy.key], summary: { title: "wall" },
      open: [], actions: ["dismiss"], expiresAt: UnixMillisSchema.parse(2), ext: {}, extra: {},
    };
    const id = inboxDeterministicId(cast.sluggo.key, item.kind, item.sourceItemId);
    if (!id.ok) throw new Error("invalid item");
    const send = vi.fn(async (_frame: Uint8Array) => {});
    const ctx = {
      key: cast.nancy.key, clock: { now: () => 1 },
      appAccess: { check: async () => {
        if (status === "throws") throw new Error("access check failed");
        return status;
      } },
    } as unknown as Parameters<typeof answerDirectShare>[0];
    await answerDirectShare(ctx, cast.sluggo.key, { send } as unknown as Parameters<typeof answerDirectShare>[2], {
      type: "haruspex:relay-items", v: 1,
      items: [{ id: id.value, kind: INBOX_ITEM_KIND, payload: base64url(canonicalJson(inboxDeliveryToWire(item))) }],
    });
    expect(decodeWire(send.mock.calls[0][0])).toMatchObject({
      type: "error", code: status === "no_access" ? "invalid_share" : "unreachable",
    });
  },
);

it("receives an authenticated local delivery once, notifies through the inbox, and shares read and dismiss state", async () => {
  const notify = vi.fn();
  const { peers, cores, env, clock, stores } = buildAddressWorld(["nancy", "sluggo", "rollo"], undefined, undefined,
    name => name === "nancy" ? { notify } : {});
  const { nancy, sluggo, rollo } = peers;
  const { appId, summary, payloadRef } = fixture.draft;
  const [unread, read, dismissed, restored] = fixture.receive.states;
  try {
    await befriend(sluggo, nancy, () => settleScenario(env));
    notify.mockClear();
    const item: InboxItemDelivery = {
      sourceItemId: RecordIdSchema.parse(fixture.receive.sourceItemId),
      kind: "share", app: appId, from: sluggo.key, to: [nancy.key],
      summary, open: [payloadRef], actions: ["open", "dismiss"], ext: {}, extra: {},
      expiresAt: UnixMillisSchema.parse(clock.now() + fixture.receive.ttlMs),
    };
    const receive = cores.nancy.receiveShare;
    expect(await receive(rollo.key, item)).toMatchObject({ ok: false, reason: "invalid_share" });
    expect(await receive(rollo.key, { ...item, from: rollo.key })).toMatchObject({ ok: false, reason: fixture.send.stranger });
    expect(await receive(sluggo.key, { ...item, to: [rollo.key] })).toMatchObject({ ok: false, reason: "invalid_share" });
    expect(await receive(sluggo.key, { ...item, expiresAt: clock.now() })).toMatchObject({ ok: false, reason: "expired" });
    expect(await receive(sluggo.key, item)).toEqual({ ok: true, value: "inserted" });
    expect(await receive(sluggo.key, item)).toEqual({ ok: true, value: "duplicate" });
    expect(await receive(sluggo.key, { ...item, summary: { title: "changed" } })).toMatchObject({ ok: false, reason: "invalid_share" });
    await nancy.idle();
    const [row] = await rows(nancy.shares.list({ app: appId, unread: true }));
    expect(row).toMatchObject({ state: unread, summary: { values: { title: summary.title } } });
    expect(await rows(nancy.shares.list({ app: "other" }))).toEqual([]);
    expect((await nancy.snapshot()).shares).toEqual({ total: 1, unread: 1 });
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "share", entryId: row.id }));
    expect(await nancy.shares.markRead(row.id)).toEqual({ ok: true });
    expect(await rows(nancy.inbox.list({ kind: "share" }))).toMatchObject([{ id: row.id, state: read }]);
    expect(await nancy.inbox.act(row.id, "dismiss")).toEqual({ ok: true });
    expect(await rows(nancy.shares.list())).toEqual([]);
    expect(await rows(nancy.shares.list({ dismissed: true }))).toMatchObject([{ id: row.id, state: dismissed }]);
    expect((await nancy.snapshot()).shares).toEqual({ total: 0, unread: 0 });
    await nancy.restart();
    expect(await nancy.shares.restore(row.id)).toEqual({ ok: true });
    expect(await rows(nancy.shares.list({ unread: false }))).toMatchObject([{ id: row.id, state: restored }]);
    expect(await nancy.inbox.act(row.id, "open")).toEqual({ ok: true, open: [payloadRef] });
    expect(await nancy.shares.restore(row.id)).toMatchObject({ ok: false, reason: "invalid_state" });
    expect(notify).toHaveBeenCalledTimes(1);

    const store = createSocialInboxStore(stores.nancy);
    const original = await store.get(RecordIdSchema.parse(row.target.id));
    if (!original.ok || !original.value) throw new Error("missing delivered share");
    const legacy = RecordIdSchema.parse("legacy-dismissed");
    expect(await store.insertReceived({ ...original.value, id: legacy, state: "dismissed" })).toMatchObject({ ok: true });
    expect(await nancy.shares.restore(`item:${legacy}`)).toEqual({ ok: true });
    expect(await nancy.inbox.act(`item:${legacy}`, "open")).toEqual({ ok: true, open: [payloadRef] });
    clock.advanceTo(item.expiresAt);
    expect((await nancy.snapshot()).shares).toEqual({ total: 0, unread: 0 });
  } finally { await Promise.all(Object.values(peers).map(peer => peer.close())); }
});

it("deduplicates owned group recipients, enforces fan-out, and does not queue offline shares", async () => {
  const dial = vi.fn();
  const { peers, env, network } = buildAddressWorld(["nancy", "sluggo", "rollo"], (transport, name) =>
    name !== "nancy" ? transport : { ...transport, dial: (...args) => { dial(...args); return transport.dial(...args); } },
    { nancy: { limits: { shares: fixture.send.shareLimit } } });
  const { nancy, sluggo, rollo } = peers;
  const settle = () => settleScenario(env);
  const friend = (peer: LocalPeer) => ({ kind: "friend", peer: peer.key } as const);
  try {
    await befriend(sluggo, nancy, settle);
    const created = await nancy.groups.create("record club");
    if (!created.ok) throw new Error(created.detail);
    expect(await nancy.groups.invite(created.value, sluggo.key)).toMatchObject({ ok: true });
    await settle();
    const [invite] = (await sluggo.snapshot()).groups.invites;
    expect(await sluggo.groups.respondToInvite(invite.id, "accept")).toMatchObject({ ok: true });
    await settle();
    const group = { kind: "group", group: created.value } as const;
    const send = (recipients: ShareDraft["recipients"]) => nancy.shares.send({ ...fixture.draft, recipients });
    dial.mockClear();
    expect(await send([{ kind: "friend", peer: ` ${sluggo.key.split(":")[1].toUpperCase()} ` }]))
      .toMatchObject({ ok: true, value: { recipientCount: 1, delivery: { delivered: [sluggo.key] } } });
    expect(await send([{ kind: "friend", peer: "invalid" }])).toMatchObject({ ok: false, reason: "invalid_share" });
    expect(await send([group, friend(sluggo)]))
      .toMatchObject({ ok: true, value: { recipientCount: 1, delivery: { delivered: [sluggo.key] } } });
    expect(await sluggo.shares.send({ ...fixture.draft, recipients: [group] }))
      .toMatchObject({ ok: false, reason: fixture.send.groupUnavailable });
    expect(await send([friend(rollo)])).toMatchObject({ ok: false, reason: fixture.send.stranger });
    await befriend(rollo, nancy, settle);
    expect(await send([group, friend(rollo)])).toMatchObject({
      ok: false, reason: fixture.send.tooMany, limit: "shares", max: fixture.send.shareLimit,
    });
    network.setOnline(sluggo.key, false);
    dial.mockClear();
    expect(await send([friend(sluggo)])).toMatchObject({ ok: false, reason: fixture.send.noWire });
    expect(dial).toHaveBeenCalledWith(sluggo.key);
    expect((await nancy.outbox.list({ kind: "share" })).items).toEqual([]);
    expect((await sluggo.snapshot()).shares).toEqual({ total: 2, unread: 2 });
  } finally { await Promise.all(Object.values(peers).map(peer => peer.close())); }
});

it("acknowledges only an exact durable share or its immutable retry on an inbox-only stream", async () => {
  const openStore = (snapshot: SocialSnapshot) => createIndexedDbSocialStore(`direct-share-${snapshot.localPeer}`, snapshot);
  let finishCommit = () => {};
  const allowCommit = new Promise<void>(resolve => { finishCommit = resolve; });
  const beforeCommit = vi.fn();
  const { peers, env, clock, network } = buildAddressWorld(
    ["nancy", "sluggo", "rollo"], undefined, undefined, undefined, undefined, snapshot => {
      const store = openStore(snapshot);
      return { async begin() {
        const tx = await store.begin();
        let insert = false;
        return {
          ...tx,
          async compareExchangeOpaque(...args) {
            insert ||= args[0] === "inbox_item" && args[2] === null;
            return tx.compareExchangeOpaque(...args);
          },
          async commit() {
            if (insert) { beforeCommit(); await allowCommit; }
            return tx.commit();
          },
        };
      } };
    },
  );
  const { nancy, sluggo, rollo } = peers;
  const wire = network.tap();
  try {
    await befriend(sluggo, nancy, () => settleScenario(env));
    const unsolicited = await network.transportFor(nancy.key).dial(sluggo.key);
    if (!unsolicited.ok) throw new Error("could not open unsolicited inbound stream");
    try {
      const frame = encodeWire({ type: "haruspex:relay-taken", v: 1, ids: ["unsolicited"] });
      for (let i = 0; i < 21; i++) await unsolicited.stream.send(frame);
    } finally {
      unsolicited.stream.close();
    }
    await settleScenario(env);
    expect((await sluggo.snapshot()).findings).toContainEqual(expect.objectContaining({
      code: "reachability_dropped", detail: expect.stringContaining('"unclassified":'),
    }));
    wire.length = 0;
    const now = clock.now();
    const expiresAt = UnixMillisSchema.parse(now + fixture.receive.ttlMs);
    const draft: ShareDraft = { ...fixture.draft, expiresAt, recipients: [{ kind: "friend", peer: nancy.key }] };
    const channel = createLoopbackChannel(async ({ method, params }) => {
      expect(method).toBe("shares_send");
      const result = await sluggo.shares.send(params.draft as ShareDraft);
      if (!result.ok) throw new Error(result.detail);
      return result;
    });
    const { shares } = createRemoteNotifications(channel, () => undefined);
    const sending = shares.send(draft);
    await vi.waitFor(() => expect(beforeCommit).toHaveBeenCalledOnce());
    expect(wire.map(decodeWire)).not.toContainEqual(expect.objectContaining({ type: "haruspex:relay-taken" }));
    finishCommit();
    const sent = await sending;
    if (!sent.ok) throw new Error(sent.detail);
    const { itemId } = sent.value;
    expect(sent.value).toEqual({ itemId, expiresAt, recipientCount: 1,
      delivery: { delivered: [nancy.key], deferred: [], failed: [] } });
    expect(wire.map(decodeWire)).toEqual([
      { type: "hello", v: 1, nodeId: sluggo.key, capabilities: { browse: "knock", features: { inbox: 1 } } },
      expect.objectContaining({ type: "hello-ok", v: 1, nodeId: nancy.key }),
      expect.objectContaining({ type: "haruspex:relay-items", v: 1 }),
      { type: "haruspex:relay-taken", v: 1, ids: [itemId] },
    ]);
    const request = decodeWire(wire[2]);
    if (request?.type !== "haruspex:relay-items") throw new Error("missing inbox item");
    const [item] = request.items;
    const bytes = fromBase64url(item.payload)!;
    const data = JSON.parse(new TextDecoder().decode(bytes));
    const expected = { source_item_id: data.source_item_id, kind: "share", app: draft.appId, from: sluggo.key,
      to: [nancy.key], summary: { ...draft.summary, subtitle: null, thumbnail: null, message: null },
      offer: null, open: [draft.payloadRef], actions: ["dismiss", "open"], expires_at: expiresAt, ext: {}, extra: {} };
    expect(bytes).toEqual(canonicalJson(expected));
    expect(inboxDeterministicId(sluggo.key, "share", data.source_item_id)).toEqual({ ok: true, value: itemId });
    expect(item).toEqual({ id: itemId, kind: INBOX_ITEM_KIND, payload: base64url(bytes) });
    const reopened = createSocialInboxStore(openStore(peerCoreSnapshot(nancy.key)));
    expect(await reopened.get(itemId)).toEqual({ ok: true, value: {
      id: itemId, rev: 1, updated_at: now, deleted_at: null, v: 1, state: "new",
      kind: "share", app: draft.appId, from: sluggo.key, to: [nancy.key], summary: draft.summary,
      open: [draft.payloadRef], actions: expected.actions, expiresAt, ext: {}, extra: {}, unknownFields: {},
    } });

    async function replay(peer: LocalPeer, id: string, payload: string, features: FeatureMap = { inbox: 1 }) {
      const dial = await network.transportFor(peer.key).dial(nancy.key);
      if (!dial.ok) throw new Error("could not dial nancy");
      const { stream } = dial;
      const frames = stream.frames()[Symbol.asyncIterator]();
      async function next() {
        const reply = await frames.next();
        return reply.done ? undefined : decodeWire(reply.value);
      }
      try {
        await stream.send(encodeWire({ type: "hello", v: 1, nodeId: peer.key, capabilities: { browse: "knock", features } }));
        expect(await next()).toMatchObject({ type: "hello-ok", nodeId: nancy.key });
        await stream.send(encodeWire({ type: "haruspex:relay-items", v: 1, items: [{ ...item, id, payload }] }));
        return await next();
      } finally { stream.close(); }
    }

    expect(await nancy.shares.markRead(`item:${itemId}`)).toEqual({ ok: true });
    expect(await reopened.setState(itemId, 1, "seen", now)).toMatchObject({ ok: true });
    const read = await reopened.get(itemId);
    expect(read).toMatchObject({ ok: true, value: { state: "seen", rev: 2 } });
    expect(await replay(sluggo, itemId, item.payload)).toEqual({ type: "haruspex:relay-taken", v: 1, ids: [itemId] });
    expect(await replay(sluggo, itemId, base64url(canonicalJson({ ...expected, summary: { title: "changed" } }))))
      .toMatchObject({ type: "error", v: 1, code: "invalid_share" });
    expect(await replay(sluggo, itemId, base64url(canonicalJson({ ...expected, to: [rollo.key] }))))
      .toMatchObject({ type: "error", v: 1, code: "invalid_share" });
    expect(await replay(sluggo, "misstated-id", item.payload)).toMatchObject({ type: "error", code: "invalid_share" });
    expect(await replay(sluggo, itemId, base64url(canonicalJson({ ...expected, expires_at: now }))))
      .toMatchObject({ type: "error", v: 1, code: "expired" });
    const strangerId = inboxDeterministicId(rollo.key, "share", data.source_item_id);
    if (!strangerId.ok) throw new Error("invalid test id");
    expect(await replay(rollo, strangerId.value, base64url(canonicalJson({ ...expected, from: rollo.key }))))
      .toMatchObject({ type: "error", v: 1, code: "not_a_friend" });
    expect(await reopened.get(itemId)).toEqual(read);
    expect(await rows(nancy.shares.list())).toMatchObject([{ id: `item:${itemId}`, state: "read" }]);
    const discarded = { ...expected, source_item_id: RecordIdSchema.parse("discarded") };
    const discardedId = inboxDeterministicId(sluggo.key, "share", discarded.source_item_id);
    if (!discardedId.ok) throw new Error("invalid test id");
    expect(await replay(sluggo, discardedId.value, base64url(canonicalJson(discarded)), { inbox: 1, [RELAY_ITEMS_FEATURE]: 1 }))
      .toEqual({ type: "haruspex:relay-taken", v: 1, ids: [discardedId.value] });
    expect(await reopened.get(discardedId.value)).toEqual({ ok: true, value: null });
  } finally {
    finishCommit();
    await Promise.all(Object.values(peers).map(peer => peer.close()));
  }
});

it.each(["unsupported", "wrong identity", "missing", "wrong id", "extra id", "wrong version", "custody", "refused", "failed"] as const)(
  "does not report delivery for a %s response",
  async (mode) => {
    const closeStale = vi.fn();
    const { peers, env, network, clock } = buildAddressWorld(["nancy", "sluggo"], (transport, name) =>
      name !== "sluggo" ? transport : {
        ...transport,
        async dial(to) {
          const result = await transport.dial(to);
          if (!result.ok) return result;
          const { stream } = result;
          return { ok: true, stream: { ...stream, closeStale() { closeStale(); stream.close(); } } };
        },
      });
    const { nancy, sluggo } = peers;
    const observed: WireMessage[] = [];
    let stop = () => {};
    try {
      await befriend(sluggo, nancy, () => settleScenario(env));
      await nancy.close();
      const wire = network.tap();
      wire.length = 0;
      stop = network.transportFor(nancy.key).onStream(async (_device, stream) => {
        const frames = stream.frames()[Symbol.asyncIterator]();
        async function next() {
          const frame = await frames.next();
          const message = frame.done ? undefined : decodeWire(frame.value);
          if (message) observed.push(message);
          return message;
        }
        try {
          const hello = await next();
          if (hello?.type !== "hello" || hello.capabilities.features?.inbox === undefined ||
              Object.keys(hello.capabilities.features).length !== 1) return;
          await stream.send(encodeWire({ type: "hello-ok", v: 1,
            nodeId: mode === "wrong identity" ? sluggo.key : nancy.key,
            capabilities: { browse: "knock", features: mode === "unsupported" ? {} : { inbox: 1 } } }));
          const request = await next();
          if (request?.type !== "haruspex:relay-items") return;
          const [{ id }] = request.items;
          if (mode === "missing") {
            await next();
            return;
          }
          const reply: WireMessage = mode === "custody"
            ? { type: "haruspex:relay-ack", v: 1, id, result: "stored" }
            : mode === "refused" || mode === "failed"
              ? { type: "error", v: 1, code: mode === "refused" ? "not_a_friend" : "failed", message: "peer-provided text" }
              : { type: "haruspex:relay-taken", v: mode === "wrong version" ? 2 : 1,
                ids: mode === "wrong id" ? ["wrong"] : mode === "extra id" ? [id, "extra"] : [id] };
          await stream.send(encodeWire(reply));
        } finally { stream.close(); }
      });
      const send = sluggo.shares.send({ ...fixture.draft, recipients: [{ kind: "friend", peer: nancy.key }] });
      if (mode === "missing") {
        await vi.waitFor(() => expect(observed.some(message => message.type === "haruspex:relay-items")).toBe(true));
        clock.advance(30_000);
      }
      expect(await send).toMatchObject(mode === "refused" ? { ok: false, reason: "not_a_friend", detail: "shares require active friends" }
        : mode === "failed" ? { ok: false, reason: "failed", detail: "could not prepare or receive share" }
          : { ok: false, reason: "unreachable" });
      expect(closeStale).toHaveBeenCalledTimes(mode === "missing" ? 1 : 0);
      expect(observed.some(message => message.type === "hello" &&
        Object.keys(message.capabilities.features ?? {}).join() === "inbox")).toBe(true);
      expect(observed.some(message => message.type === "haruspex:relay-items"))
        .toBe(mode !== "unsupported" && mode !== "wrong identity");
      const frames = wire.map(decodeWire);
      if (mode === "custody") expect(frames).toContainEqual(expect.objectContaining({ type: "haruspex:relay-ack", result: "stored" }));
      expect(frames.some(message => message?.type === "haruspex:relay-put")).toBe(false);
      expect((await sluggo.outbox.list({ kind: "share" })).items).toEqual([]);
    } finally {
      stop();
      await Promise.all(Object.values(peers).map(peer => peer.close()));
    }
  },
);
