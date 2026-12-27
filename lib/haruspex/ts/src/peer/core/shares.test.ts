import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import type { InboxItemDelivery } from "../../inbox/model.js";
import type { InboxListSource } from "../../inbox/read-model/contracts.js";
import { createSocialInboxStore } from "../../inbox/social-store.js";
import { RecordIdSchema, UnixMillisSchema } from "../../social/core/primitives.js";
import { settleScenario } from "../../testing/peer/scenario.js";
import { buildAddressWorld } from "../../testing/peer/world.js";
import type { LocalPeer } from "../api.js";
import type { ShareDraft } from "../shares.js";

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

it("deduplicates owned group recipients, enforces fan-out, and never queues or sends without a wire contract", async () => {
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
      .toMatchObject({ ok: false, reason: fixture.send.noWire });
    expect(await send([{ kind: "friend", peer: "invalid" }])).toMatchObject({ ok: false, reason: "invalid_share" });
    expect(await send([group, friend(sluggo)])).toMatchObject({ ok: false, reason: fixture.send.noWire });
    expect(dial).not.toHaveBeenCalled();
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
    expect(dial).not.toHaveBeenCalled();
    expect((await nancy.outbox.list({ kind: "share" })).items).toEqual([]);
    expect((await sluggo.snapshot()).shares).toEqual({ total: 0, unread: 0 });
  } finally { await Promise.all(Object.values(peers).map(peer => peer.close())); }
});
