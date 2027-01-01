import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import type { InboxEntry, InboxKind, InboxListSource, InboxMessage, Notification, NotificationPolicy } from "../../../inbox/read-model/contracts.js";
import { notificationFor, notificationWindow } from "../../../inbox/read-model/notifications.js";
import { NO_EXPIRY_AT, type InboxItem } from "../../../inbox/model.js";
import { createSocialInboxStore } from "../../../inbox/social-store.js";
import { createMemoryDeviceOpStore } from "../../../devices/memory.js";
import { createAddKey, createGenesis } from "../../../devices/statement.js";
import { RecordIdSchema, UnixMillisSchema } from "../../../social/core/primitives.js";
import { createMemorySocialStore } from "../../../social/store/memory.js";
import { createSyncStore } from "../../../sync/store.js";
import { DEVICE_SYNC_VERSION, syncKinds } from "../../../sync/messages.js";
import { cast, castSigner, createSeqIds } from "../../../testing/peer/cast.js";
import { createManualClock } from "../../../testing/peer/clock.js";
import { createLoopbackNetwork } from "../../../testing/peer/loopback.js";
import { previousPeers } from "../../../testing/peer/declared.js";
import { parseScenario, settleScenario } from "../../../testing/peer/scenario.js";
import { buildAddressWorld, buildWorld } from "../../../testing/peer/world.js";
import { parseVersionPolicy } from "../../../version/policy.js";
import { assemblePeer } from "../../assemble.js";
import { personView } from "../../projections.js";
import { peerCoreSnapshot } from "../ids.js";
import { entry } from "./entry.js";

type StateFixture = { kind: string; record: { id: string } & Pick<InboxEntry, "state" | "resolution"> };
const fixture = JSON.parse(readFileSync(new URL("../../../../../rust/fixtures/peer/notifications.json", import.meta.url), "utf8")) as {
  policyCases: {
    name: string; kind: InboxKind; app?: string; minuteUtc: number; policy: NotificationPolicy; state?: InboxEntry["state"];
    body?: InboxMessage; actor?: boolean; urgency?: Notification["urgency"];
  }[];
  delivery: { initialTarget: string; distinctTargets: number; firstAccepted: number; nextWindowAtMs: number };
  sources: Record<string, { kind: InboxKind; state: InboxEntry["state"]; actions: string[] }>;
  outboxExpiry: { afterMs: number; id: string };
  sync: {
    version: number; previousVersion: number;
    policyWrite: { kind: string; record: { id: string; notification_policy: NotificationPolicy } };
    entryWrite: StateFixture; newerEntry: StateFixture; unrelatedEntry: StateFixture;
  };
};

const shareSummary = { key: "inbox-summary-share", values: { title: "a rehearsal" } } as const;
const sender = personView(cast.fritzi.key, "fritzi");

it.each(fixture.policyCases)("$name", ({ kind, app, minuteUtc, policy, state, body, actor, urgency }) => {
  const now = minuteUtc * 60_000;
  const row = entry("share-a", {
    kind, app, ...(state ? { state } : {}), createdAt: now, from: sender,
    summary: kind === "security" ? { key: "inbox-notification-security" } : shareSummary,
  });
  const notification = notificationFor(row, policy, now);
  if (!body) expect(notification).toBeUndefined();
  else {
    expect(notification).toMatchObject({ id: row.id, entryId: row.id, kind, body, urgency, target: row.target, createdAt: now });
    expect(notification?.actor).toEqual(actor ? sender : undefined);
  }
});

it("coalesces a group, bounds bursts, and reopens the budget at the shared boundary", () => {
  const { initialTarget, distinctTargets, firstAccepted, nextWindowAtMs } = fixture.delivery;
  const deliver = notificationWindow();
  const notification = (id: string, target: string) => notificationFor(entry(id, {
    kind: "system", from: { ...sender, id: target }, createdAt: 0, summary: { key: "inbox-notification-system" },
  }), {}, 0)!;
  expect(deliver(notification("one", initialTarget), 0)).toBe(true);
  expect(deliver(notification("two", initialTarget), 1)).toBe(false);
  expect(Array.from({ length: distinctTargets }, (_, index) => deliver(notification(`other-${index}`, `${index}`), 2))
    .filter(Boolean)).toHaveLength(firstAccepted - 1);
  expect(deliver(notification("later", initialTarget), nextWindowAtMs)).toBe(true);
});

it("uses the shared record contract, gates by sync version, and keeps the newer state per entry", async () => {
  const { sync } = fixture;
  const clock = createManualClock();
  const identity = cast.nancy.key;
  const syncStore = (device = identity) => createSyncStore(createMemorySocialStore(peerCoreSnapshot(identity)), clock, identity, device);
  const owner = syncStore(), sibling = syncStore(cast.sluggo.key);
  const write = (store: typeof owner, { record: { id, state, resolution } }: StateFixture) =>
    store.writeInboxStates([{ id, status: { state, resolution } }]);
  const policy = (await owner.writeFields("peer_settings", { notification_policy: sync.policyWrite.record.notification_policy }))!;
  const [read] = await write(owner, sync.entryWrite);
  expect(read).toMatchObject(sync.entryWrite);
  expect(policy).toMatchObject(sync.policyWrite);
  expect(sync.version).toBe(sync.previousVersion + 1);
  expect(sync.version).toBeLessThanOrEqual(DEVICE_SYNC_VERSION);
  expect((await sibling.apply([policy, read], identity, syncKinds(sync.previousVersion))).accepted).toEqual([policy]);
  expect((await sibling.apply([read], identity, syncKinds(sync.version))).accepted).toEqual([read]);
  expect(await sibling.fieldRecord("peer_settings")).toMatchObject(sync.policyWrite);
  clock.advance(1);
  const [dismissed] = await write(sibling, sync.newerEntry);
  const [unrelated] = await write(owner, sync.unrelatedEntry);
  expect(dismissed).toMatchObject(sync.newerEntry);
  await owner.apply([dismissed, read], cast.sluggo.key, syncKinds(sync.version));
  const { id, ...status } = sync.newerEntry.record;
  expect([...await owner.inboxStates()].sort()).toEqual([
    [id, { ...status, stamp: dismissed.record.hlc }],
    [unrelated.record.id, { state: "read", stamp: unrelated.record.hlc }],
  ]);
  const [skipped] = await owner.writeInboxStates([{ id, status: { state: "unread" }, expected: read.record.hlc }]);
  expect(skipped).toBeUndefined();
  const [restored] = await owner.writeInboxStates([{ id, status: { state: "unread" }, expected: dismissed.record.hlc }]);
  expect(restored.record).not.toHaveProperty("resolution");
});

it("syncs independent thread mutes and ignores unsupported record and protocol versions", async () => {
  const clock = createManualClock();
  const identity = cast.nancy.key;
  const store = (device: typeof identity) =>
    createSyncStore(createMemorySocialStore(peerCoreSnapshot(identity)), clock, identity, device);
  const first = store(identity), second = store(cast.sluggo.key);
  const a = (await first.writeChatMute("thread-a", true))!;
  const b = (await second.writeChatMute("thread-b", true))!;
  expect((await second.apply([a], identity, syncKinds(6))).ignored).toBe(1);
  expect((await second.apply([{ ...a, record: { ...a.record, v: 2 } }], identity, syncKinds(7))).ignored).toBe(1);
  await second.apply([a], identity, syncKinds(7));
  await first.apply([b], cast.sluggo.key, syncKinds(7));
  expect([...await first.chatMutes()].sort()).toEqual([["thread-a", true], ["thread-b", true]]);
  expect([...await second.chatMutes()].sort()).toEqual([["thread-a", true], ["thread-b", true]]);
  clock.advance(1);
  const unmuted = (await second.writeChatMute("thread-a", false))!;
  await first.apply([unmuted], cast.sluggo.key, syncKinds(7));
  expect((await first.chatMutes()).get("thread-a")).toBe(false);
});

async function rows(source: InboxListSource) {
  await vi.waitFor(() => expect(source.status()).toBe("idle"));
  return source.items();
}

function expectSource(name: string, row: InboxEntry) {
  const { kind, state, actions } = row;
  expect({ kind, state, actions: actions.map(({ id }) => id) }).toEqual(fixture.sources[name]);
}

it("projects friend requests/outcomes, groups and failures, dispatches actions, and undoes filtered dismissal", async () => {
  const notify = vi.fn<(value: Notification) => void>();
  const { peers: { nancy, sluggo }, env, clock } = buildAddressWorld(["nancy", "sluggo"], undefined, undefined,
    (name) => name === "sluggo" ? { notify } : {});
  try {
    const filtered = vi.fn();
    const off = sluggo.notifications.subscribe(filtered, (item) => item.kind === "request-failed");
    await nancy.addFriend(sluggo.key);
    await settleScenario(env);
    const [received] = await rows(sluggo.inbox.list({ kind: "friend-request" }));
    expectSource("friendRequest", received);
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ entryId: received.id, kind: "friend-request" }));
    expect((await sluggo.snapshot()).inbox).toMatchObject({ unread: 1, actionable: 1 });
    expect(await sluggo.inbox.act(received.id, "accept")).toEqual({ ok: true });
    await settleScenario(env);
    expectSource("requestOutcome", (await rows(nancy.inbox.list({ kind: "request-outcome" })))[0]);
    const group = await nancy.groups.create("test group");
    if (!group.ok) throw new Error(group.reason);
    await nancy.groups.invite(group.value, sluggo.key);
    await settleScenario(env);
    const [invite] = await rows(sluggo.inbox.list({ kind: "group-invite" }));
    expectSource("groupInvite", invite);
    expect(await sluggo.inbox.act(invite.id, "accept")).toEqual({ ok: true });
    expect(await rows(sluggo.inbox.list({ kind: "group-invite", handled: true }))).toMatchObject([{ id: invite.id, state: "resolved" }]);
    expect(await nancy.groups.rename(group.value, "renamed test group")).toEqual({ ok: true });
    await settleScenario(env);
    expectSource("groupNotice", (await rows(sluggo.inbox.list({ kind: "system" })))[0]);

    const send = vi.fn(() => ({ status: "fail", reason: "fixture" }) as const);
    sluggo.registerOutboxKind("fixture", { send });
    await sluggo.outbox.enqueue({ id: "failed-a", kind: "fixture", target: nancy.key, payloadRef: "payload-a" });
    clock.advance(1);
    await sluggo.outbox.enqueue({ id: "failed-b", kind: "fixture", target: nancy.key, payloadRef: "payload-b" });
    await settleScenario(env);
    const failures = sluggo.inbox.list({ kind: "request-failed", limit: 1 });
    expect(await rows(failures)).toMatchObject([{ id: "request-failed:failed-b" }]);
    expectSource("outboxFailure", failures.items()[0]);
    expect(failures.hasMore("end")).toBe(true);
    await failures.loadMore("end");
    expect(failures.items()).toHaveLength(2);
    expect(await sluggo.inbox.act("request-failed:failed-b", "retry")).toMatchObject({ ok: true });
    expect(send).toHaveBeenCalledTimes(3);
    expect(filtered).toHaveBeenCalledTimes(1);
    const undo = await sluggo.inbox.dismissAll({ kind: "request-failed" });
    expect(await rows(sluggo.inbox.list({ kind: "request-failed", state: "dismissed" })))
      .toMatchObject([{ actions: [] }, { actions: [] }]);
    expect(await undo.undo()).toEqual({ ok: true });
    expect(await rows(sluggo.inbox.list({ kind: "request-failed", state: "unread" }))).toHaveLength(2);
    const expired = await sluggo.inbox.dismissAll({ kind: "request-failed" });
    clock.advance(expired.undoMs);
    expect(await expired.undo()).toMatchObject({ ok: false, reason: "undo_expired" });
    off();
  } finally { await Promise.all([nancy.close(), sluggo.close()]); }
});

it("marks only matching unread inbox entries as read in one batch", async () => {
  const { peers: { nancy, sluggo }, env } = buildAddressWorld(["nancy", "sluggo"]);
  try {
    await nancy.addFriend(sluggo.key);
    await settleScenario(env);
    expect(await rows(sluggo.inbox.list({ kind: "friend-request", state: "unread" }))).toHaveLength(1);
    expect(await sluggo.notifications.markAllRead({ kind: "group-invite" })).toEqual({ ok: true });
    expect(await rows(sluggo.inbox.list({ kind: "friend-request", state: "unread" }))).toHaveLength(1);
    expect(await sluggo.notifications.markAllRead({ kind: "friend-request" })).toEqual({ ok: true });
    expect(await rows(sluggo.inbox.list({ kind: "friend-request", state: "read" }))).toHaveLength(1);
    expect(await sluggo.notifications.markAllRead()).toEqual({ ok: true });
    expect(await rows(sluggo.inbox.list({ state: "unread" }))).toHaveLength(0);
  } finally { await Promise.all([nancy.close(), sluggo.close()]); }
});

it("keeps an expired outbox failure visible without offering a retry", async () => {
  const notify = vi.fn();
  const { peers: { nancy, sluggo }, clock, env } = buildAddressWorld(["nancy", "sluggo"], undefined, undefined,
    (name) => name === "nancy" ? { notify } : {});
  try {
    const { id, afterMs } = fixture.outboxExpiry;
    const send = vi.fn(() => ({ status: "retry", reason: "unreachable" }) as const);
    nancy.registerOutboxKind("fixture", { send, schedule: { steps: [afterMs * 2], phases: [], then: afterMs * 2 } });
    await nancy.outbox.enqueue({ id, kind: "fixture", target: sluggo.key, payloadRef: "payload", expiresAt: clock.now() + afterMs });
    clock.advance(afterMs);
    await settleScenario(env);
    const [failed] = await rows(nancy.inbox.list({ kind: "request-failed" }));
    expectSource("outboxExpired", failed);
    expect(await nancy.inbox.act(failed.id, "retry")).toEqual({ ok: false, reason: "invalid_action" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ entryId: failed.id }));
  } finally { await Promise.all([nancy.close(), sluggo.close()]); }
});

it("shows an app asking to connect as an inbox row until it is answered", async () => {
  const notify = vi.fn();
  const { peers: { nancy } } = buildAddressWorld(["nancy"], undefined, undefined, () => ({ notify }));
  try {
    const asked = await nancy.apps.request("club", { read: [{ kind: "dataset", name: "profile" }], write: [] }, "show your name");
    if (!asked.ok) throw new Error(asked.detail);
    const [row] = await rows(nancy.inbox.list({ kind: "app-consent" }));
    expect(row).toMatchObject({ app: "club", state: "unread", target: { kind: "app-consent", id: asked.value.id } });
    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(expect.objectContaining({ entryId: row.id })));
    expect(await nancy.apps.decline(asked.value.id)).toEqual({ ok: true });
    expect(await rows(nancy.inbox.list({ kind: "app-consent" }))).toEqual([]);
  } finally { await nancy.close(); }
});

it("projects one informational app-added row per item and reads it like any row", async () => {
  const clock = createManualClock();
  const identity = cast.sluggo.key;
  const store = createMemorySocialStore(peerCoreSnapshot(identity));
  const { peer, core } = assemblePeer({
    identity: { key: identity, card: cast.sluggo.card }, store,
    transport: createLoopbackNetwork({ clock }).transportFor(identity), clock, signer: castSigner("sluggo"),
    ids: createSeqIds("sluggo"), presence: { audience: "nobody" }, reachability: "open",
  });
  try {
    await peer.idle();
    for (let index = 0; index < 2; index++) {
      await createSocialInboxStore(store).insertReceived({
        id: RecordIdSchema.parse("app-added-a"), kind: "app-added", app: "wall", from: cast.nancy.key, to: [identity],
        rev: 1, v: 1, updated_at: clock.now(), deleted_at: null, expiresAt: UnixMillisSchema.parse(NO_EXPIRY_AT),
        state: "new", summary: { title: "wall" }, open: [], actions: ["dismiss"], ext: {}, extra: {},
      });
    }
    await core.refresh();
    await peer.idle();
    const added = await rows(peer.inbox.list({ kind: "app-added" }));
    expect(added).toHaveLength(1);
    expectSource("appAdded", added[0]);
    expect(added[0].summary).toMatchObject({ key: "inbox-notification-app-added", values: { app: "wall" } });
    expect(await peer.notifications.markRead(added[0].id)).toEqual({ ok: true });
    expect((await peer.snapshot()).inbox.unread).toBe(0);
  } finally { await peer.close(); }
});

it("persists ignore through the owning service instead of reducing it to a display state", async () => {
  const { peers: { nancy, sluggo }, env } = buildWorld(["nancy", "sluggo"]);
  try {
    await nancy.addFriend(sluggo.key);
    await settleScenario(env);
    const [request] = await rows(sluggo.inbox.list({ kind: "friend-request" }));
    expect(await sluggo.inbox.act(request.id, "ignore")).toEqual({ ok: true });
    await sluggo.restart();
    expectSource("friendIgnored", (await rows(sluggo.inbox.list({ kind: "friend-request", handled: true })))[0]);
    expect((await sluggo.snapshot()).inbox.unread).toBe(0);
  } finally { await Promise.all([nancy.close(), sluggo.close()]); }
});

it("emits a semantic limit entry even when policy suppresses its notification", async () => {
  const notify = vi.fn();
  const { peers: { nancy }, env } = buildAddressWorld(["nancy"], undefined, { nancy: { limits: { groups: 1 } } },
    () => ({ notify, notifyPolicy: { kinds: { system: false } } }));
  try {
    const events = vi.fn();
    const off = nancy.subscribeEvents(events);
    expect(await nancy.groups.create("first")).toMatchObject({ ok: true });
    expect(await nancy.groups.create("over quota")).toMatchObject({ ok: false, reason: "limit_reached" });
    await settleScenario(env);
    const [row] = await rows(nancy.inbox.list({ kind: "system" }));
    expectSource("limitReached", row);
    expect(events).toHaveBeenCalledExactlyOnceWith({ type: "inbox.entry", entry: row });
    expect(notify).not.toHaveBeenCalled();
    off();
  } finally { await nancy.close(); }
});

it("notifies about a peer requiring a version update, even when security is switched off", async () => {
  const version = parseScenario(JSON.parse(readFileSync(new URL(
    "../../../../../rust/fixtures/scenarios/version/retired-version-refused-with-notice.json", import.meta.url,
  ), "utf8")));
  const policy = parseVersionPolicy(version.policy);
  if (!policy.ok) throw new Error(policy.error);
  const notify = vi.fn();
  const { peers: { nancy, fritzi }, env } = buildAddressWorld(["nancy", "fritzi"], previousPeers(version), version.peers,
    (name) => ({ versionPolicy: policy.value, ...(name === "nancy" ? { notify, notifyPolicy: { kinds: { security: false } } } : {}) }));
  try {
    await fritzi.addFriend(nancy.key);
    await settleScenario(env);
    const [row] = await rows(nancy.inbox.list({ kind: "security" }));
    expectSource("versionRequired", row);
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      entryId: row.id, urgency: "alert", body: { key: "policy-update-required-detail", values: { version: "1.0.0" } },
    }));
  } finally { await Promise.all([nancy.close(), fritzi.close()]); }
});

it("syncs policy and read state between local peer facades without re-alerting", async () => {
  const clock = createManualClock();
  const network = createLoopbackNetwork({ clock });
  const identity = cast.nancy.key;
  const genesis = await createGenesis(castSigner("nancy"));
  const history = [genesis, await createAddKey(identity, castSigner("nancy"), castSigner("sluggo"), [genesis.id], clock.now())];
  const receive = (store: ReturnType<typeof createMemorySocialStore>, extra: Partial<InboxItem> = {}) =>
    createSocialInboxStore(store).insertReceived({
      id: RecordIdSchema.parse("share-a"), kind: "share", app: "studio", from: cast.fritzi.key, to: [identity],
      rev: 1, v: 1, updated_at: clock.now(), deleted_at: null, expiresAt: UnixMillisSchema.parse(NO_EXPIRY_AT),
      state: "new", summary: { title: "a rehearsal" }, open: [{ target: "web", url: "https://example.com/" }],
      actions: ["open", "dismiss"], ext: {}, extra: {}, ...extra,
    });
  const make = async (name: "nancy" | "sluggo") => {
    const other = cast[name === "nancy" ? "sluggo" : "nancy"].key;
    const ops = createMemoryDeviceOpStore();
    await ops.put(identity, history);
    const notify = vi.fn();
    const store = createMemorySocialStore(peerCoreSnapshot(identity));
    const assembled = assemblePeer({
      identity: { key: identity, card: cast.nancy.card }, store, transport: network.transportFor(cast[name].key),
      clock, signer: castSigner(name), ids: createSeqIds(name), presence: { audience: "nobody" }, reachability: "open",
      devices: { identity, ops }, sync: { siblings: [other] }, notify,
    });
    await assembled.peer.idle();
    return { ...assembled, notify, store };
  };
  const laptop = await make("nancy"), phone = await make("sluggo");
  try {
    const { sync } = fixture;
    const policy = { ...sync.policyWrite.record.notification_policy, quietHours: { start: 0, end: 0 } };
    expect(await laptop.peer.notifications.setPolicy(policy)).toEqual({ ok: true });
    expect((await receive(laptop.store)).ok).toBe(true);
    await laptop.core.refresh();
    await laptop.peer.idle();
    const [item] = await rows(laptop.peer.inbox.list({ kind: "share" }));
    expectSource("share", item);
    expect(item).toMatchObject({ id: sync.entryWrite.record.id, state: "unread", summary: shareSummary });
    expect(await laptop.peer.inbox.act(item.id, "open")).toEqual({ ok: true, open: [{ target: "web", url: "https://example.com/" }] });
    await laptop.core.refresh();
    await network.settle();
    expect((await receive(phone.store)).ok).toBe(true);
    await phone.core.refresh();
    await phone.peer.idle();
    expect(await phone.peer.notifications.policy()).toEqual(policy);
    expect(await rows(phone.peer.inbox.list({ kind: "share" }))).toMatchObject([{ id: item.id, state: "read" }]);
    expect(phone.notify).not.toHaveBeenCalled();
    expect(laptop.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      kind: "share", body: { key: "inbox-notification-open" },
    }));
    expect(laptop.notify.mock.calls[0][0]).not.toHaveProperty("actor");
    expect(await phone.peer.notifications.list(({ kind }) => kind === "share")).toEqual([]);
    expectSource("deviceSecurity", (await rows(phone.peer.inbox.list({ kind: "security" })))[0]);

    await phone.peer.notifications.setPolicy({ ...policy, apps: { studio: false } });
    expect((await receive(phone.store, { id: RecordIdSchema.parse("app-a"), kind: "announcement" })).ok).toBe(true);
    await phone.core.refresh();
    await phone.peer.idle();
    const [app] = await rows(phone.peer.inbox.list({ kind: "app:studio/announcement", app: "studio" }));
    expectSource("appItem", app);
    expect(phone.notify).not.toHaveBeenCalled();
    expect(await phone.peer.inbox.act(app.id, "open")).toEqual({ ok: false, reason: "invalid_action" });
  } finally { await Promise.all([laptop.peer.close(), phone.peer.close()]); }
});
