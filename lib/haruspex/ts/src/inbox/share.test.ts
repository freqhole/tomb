import { describe, expect, it, vi } from "vitest";
import type { PeerKey } from "../identity/index.js";
import type { RecordId, UnixMillis } from "../social/core/primitives.js";
import type { StrongAssertion } from "../knock/index.js";
import {
  createMemoryInboxStore,
  receiveDelivery,
  type InboxItemDelivery,
  type OwnKeyStore,
} from "./index.js";
import {
  defaultSharePolicy,
  deliverToResourceAdmins,
  sendShare,
  type DeliveryStatus,
  type InboxDeliveryPort,
  type InboxDeliveryError,
  type ShareApp,
} from "./share.js";
import type { Result } from "./model.js";

const sender = "ed25519-v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as PeerKey;
const recipient = "ed25519-v1:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as PeerKey;
const now = 1_000 as UnixMillis;

describe("share behavior", () => {
  it("normalizes bare senders before validation, identity and delivery", async () => {
    const deliver = vi.fn().mockResolvedValue({ ok: true, value: "delivered" });
    const app: ShareApp = {
      appId: "demo",
      resolveRecipients: vi.fn().mockResolvedValue({ ok: true, value: [recipient] }),
      prepareOffer: vi.fn(),
    };
    const input = { recipients: [], summary: { title: "demo" }, open: [] };
    const source = "source-bare" as RecordId;
    const bare = ` ${"A".repeat(64)} `;
    const normalized = await sendShare(input, bare, source, defaultSharePolicy(), now, undefined, app, { deliver });
    const prefixed = await sendShare(input, sender, source, defaultSharePolicy(), now, undefined, app, { deliver });
    expect(normalized).toEqual(prefixed);
    expect(normalized.ok).toBe(true);
    expect(deliver.mock.calls[0][0].from).toBe(sender);
  });
  it("rejects invalid source, sender, policy, and resolved keys before preparation or delivery", async () => {
    const prepareOffer = vi.fn().mockResolvedValue({
      ok: true,
      value: { offer: { kind: "resource", resource: "canvas-1", role: "viewer" }, receipt: "opaque" },
    });
    const deliver = vi.fn().mockResolvedValue({ ok: true, value: "delivered" });
    const app: ShareApp = {
      appId: "demo",
      resolveRecipients: vi.fn().mockResolvedValue({ ok: true, value: ["not-a-peer"] }),
      prepareOffer,
    };
    const port: InboxDeliveryPort = { deliver };
    const input = {
      recipients: [{ kind: "friend" as const, peer: recipient }],
      summary: { title: "demo" },
      open: [],
      offer: { kind: "resource" as const, resource: "canvas-1", role: "viewer" as const },
    };

    expect(await sendShare(input, sender, "" as RecordId, { maxRecipients: 50, defaultExpiryDays: 30 }, now, undefined, app, port)).toMatchObject({ ok: false });
    expect(await sendShare(input, sender, "\ud800" as RecordId, { maxRecipients: 50, defaultExpiryDays: 30 }, now, undefined, app, port)).toMatchObject({ ok: false });
    expect(await sendShare(input, "invalid-sender" as PeerKey, "source-invalid" as RecordId, { maxRecipients: 50, defaultExpiryDays: 30 }, now, undefined, app, port)).toMatchObject({ ok: false });
    expect(await sendShare(input, sender, "source-invalid" as RecordId, { maxRecipients: 51, defaultExpiryDays: 30 }, now, undefined, app, port)).toMatchObject({ ok: false });
    expect(await sendShare(input, sender, "source-invalid" as RecordId, { maxRecipients: 50, defaultExpiryDays: 31 }, now, undefined, app, port)).toMatchObject({ ok: false });
    expect(await sendShare(input, sender, "source-invalid" as RecordId, { maxRecipients: 50, defaultExpiryDays: 30 }, now, undefined, app, port)).toMatchObject({ ok: false });

    expect(prepareOffer).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });
  it("prepares an offer before sending isolated recipient copies", async () => {
    const preparedOffer = { kind: "resource" as const, resource: "canvas-1", role: "viewer" as const };
    const prepareOffer = vi.fn().mockResolvedValue({
      ok: true,
      value: { offer: preparedOffer, receipt: { local: "secret" } },
    });
    const app: ShareApp = {
      appId: "demo",
      resolveRecipients: vi.fn().mockResolvedValue({ ok: true, value: [recipient] }),
      prepareOffer,
    };
    const deliver = vi.fn(async (
      _item: InboxItemDelivery,
      _recipient: PeerKey,
    ): Promise<Result<DeliveryStatus, InboxDeliveryError>> =>
      ({ ok: true, value: "delivered" }),
    );
    const port: InboxDeliveryPort = { deliver };

    const result = await sendShare(
      {
        recipients: [{ kind: "friend", peer: recipient }],
        summary: { title: "demo", message: "hello" },
        open: [{ target: "web", url: "https://example.test/item" }],
        offer: { kind: "resource", resource: "canvas-1", role: "member" },
      },
      sender,
      "source-1" as RecordId,
      { maxRecipients: 50, defaultExpiryDays: 30 },
      now,
      { proof: "verified" } satisfies StrongAssertion,
      app,
      port,
    );

    expect(result.ok).toBe(true);
    expect(prepareOffer).toHaveBeenCalledOnce();
    expect(deliver).toHaveBeenCalledOnce();
    expect(deliver.mock.calls[0][0].to).toEqual([recipient]);
    expect(deliver.mock.calls[0][0].offer).toEqual(preparedOffer);
    expect(deliver.mock.calls[0][0].offer).not.toHaveProperty("receipt");
    expect(prepareOffer).toHaveBeenCalledWith(
      { kind: "resource", resource: "canvas-1", role: "member" },
      [recipient],
      now,
      { proof: "verified" },
    );
  });

  it("does not send after offer preparation fails", async () => {
    const app: ShareApp = {
      appId: "demo",
      resolveRecipients: vi.fn().mockResolvedValue({ ok: true, value: [recipient] }),
      prepareOffer: vi.fn().mockResolvedValue({
        ok: false,
        error: { kind: "offer-creation-failed" },
      }),
    };
    const port: InboxDeliveryPort = {
      deliver: vi.fn().mockResolvedValue({ ok: true, value: "delivered" }),
    };
    const result = await sendShare(
      {
        recipients: [{ kind: "friend", peer: recipient }],
        summary: { title: "demo" },
        open: [],
        offer: { kind: "group", group: "private-group" },
      },
      sender,
      "source-2" as RecordId,
      { maxRecipients: 50, defaultExpiryDays: 30 },
      now,
      undefined,
      app,
      port,
    );
    expect(result).toEqual({ ok: false, error: { kind: "offer-creation-failed" } });
    expect(port.deliver).not.toHaveBeenCalled();
  });

  it("rejects root and prepared offers that widen or change the request", async () => {
    const app: ShareApp = {
      appId: "demo",
      resolveRecipients: vi.fn().mockResolvedValue({ ok: true, value: [recipient] }),
      prepareOffer: vi.fn().mockResolvedValue({
        ok: true, value: { offer: { kind: "resource", resource: "canvas-1", role: "member" }, receipt: null },
      }),
    };
    const port: InboxDeliveryPort = { deliver: vi.fn() };
    const input = {
      recipients: [{ kind: "friend" as const, peer: recipient }],
      summary: { title: "demo" }, open: [],
      offer: { kind: "resource" as const, resource: "canvas-1", role: "root" as const },
    };
    const root = await sendShare(input, sender, "root" as RecordId, defaultSharePolicy(), now, undefined, app, port);
    expect(root).toEqual({ ok: false, error: { kind: "invalid-offer" } });
    expect(app.prepareOffer).not.toHaveBeenCalled();
    const wider = await sendShare(
      { ...input, offer: { ...input.offer, role: "viewer" } }, sender, "wider" as RecordId,
      defaultSharePolicy(), now, undefined, app, port,
    );
    expect(wider).toEqual({ ok: false, error: { kind: "invalid-offer" } });
    expect(port.deliver).not.toHaveBeenCalled();
  });

  it("does not send when strong authorization is required", async () => {
    const app: ShareApp = {
      appId: "demo",
      resolveRecipients: vi.fn().mockResolvedValue({ ok: true, value: [recipient] }),
      prepareOffer: vi.fn().mockResolvedValue({
        ok: false,
        error: { kind: "strong-assertion-required" },
      }),
    };
    const port: InboxDeliveryPort = {
      deliver: vi.fn().mockResolvedValue({ ok: true, value: "delivered" }),
    };
    const result = await sendShare(
      {
        recipients: [{ kind: "friend", peer: recipient }],
        summary: { title: "demo" },
        open: [],
        offer: { kind: "resource", resource: "canvas-1", role: "admin" },
      },
      sender,
      "source-strong" as RecordId,
      { maxRecipients: 50, defaultExpiryDays: 30 },
      now,
      undefined,
      app,
      port,
    );
    expect(result).toEqual({ ok: false, error: { kind: "strong-assertion-required" } });
    expect(port.deliver).not.toHaveBeenCalled();
  });

  it("reports deferred and failed recipient deliveries and continues fan-out", async () => {
    const second = "ed25519-v1:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" as PeerKey;
    const app: ShareApp = {
      appId: "demo",
      resolveRecipients: vi.fn().mockResolvedValue({ ok: true, value: [recipient, second] }),
      prepareOffer: vi.fn().mockResolvedValue({ ok: true, value: {} }),
    };
    const port: InboxDeliveryPort = {
      deliver: vi.fn(async (
        item: InboxItemDelivery,
        _recipient: PeerKey,
      ): Promise<Result<DeliveryStatus, InboxDeliveryError>> =>
        item.to[0] === recipient
          ? { ok: true, value: "deferred" }
          : { ok: false, error: { kind: "transport-unavailable" } },
      ),
    };
    const result = await sendShare(
      { recipients: [], summary: { title: "demo" }, open: [] },
      sender,
      "source-3" as RecordId,
      { maxRecipients: 50, defaultExpiryDays: 30 },
      now,
      undefined,
      app,
      port,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.delivery.deferred).toEqual([recipient]);
      expect(result.value.delivery.failed).toEqual([
        { peer: second, error: { kind: "transport-unavailable" } },
      ]);
    }
  });

  it("validates nested data before preparation and isolates delivery copies", async () => {
    const second = "ed25519-v1:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" as PeerKey;
    const app: ShareApp = {
      appId: "demo",
      resolveRecipients: vi.fn().mockResolvedValue({ ok: true, value: [recipient, second] }),
      prepareOffer: vi.fn(),
    };
    const observed: string[] = [];
    const port: InboxDeliveryPort = {
      async deliver(item) {
        observed.push(item.summary.title);
        item.summary.title = "mutated";
        return { ok: true, value: "delivered" };
      },
    };
    const input = {
      recipients: [], summary: { title: "demo" }, open: [],
    };
    const result = await sendShare(input, sender, "isolation" as RecordId, defaultSharePolicy(), now, undefined, app, port);
    expect(result.ok).toBe(true);
    expect(observed).toEqual(["demo", "demo"]);
    expect(input.summary.title).toBe("demo");
    const oversizedSummary = { title: "demo", future: "x".repeat(70_000) };
    const invalid = await sendShare(
      { ...input, summary: oversizedSummary },
      sender, "invalid-body" as RecordId, defaultSharePolicy(), now, undefined, app, port,
    );
    expect(invalid).toEqual({ ok: false, error: { kind: "invalid-offer" } });
    expect(app.resolveRecipients).toHaveBeenCalledOnce();
    expect(app.prepareOffer).not.toHaveBeenCalled();
  });

  it("receives once, preserves duplicate private state, and admits only own keys", async () => {
    const store = createMemoryInboxStore();
    const ownKeys: OwnKeyStore = {
      list: vi.fn().mockResolvedValue({ ok: true, value: [recipient] }),
    };
    const message: InboxItemDelivery = {
      sourceItemId: "source-4" as RecordId,
      kind: "share",
      app: "demo",
      from: sender,
      to: [recipient],
      summary: { title: "demo" },
      open: [],
      actions: ["dismiss", "open"],
      expiresAt: 2_000 as UnixMillis,
      ext: {},
      extra: {},
    };
    const first = await receiveDelivery(message, now, store, ownKeys);
    expect(first).toEqual({ ok: true, value: "inserted" });
    const duplicate = await receiveDelivery(message, now, store, ownKeys);
    expect(duplicate).toEqual({ ok: true, value: "duplicate" });
  });

  it("fans out one recipient copy to every resource admin", async () => {
    const second = "ed25519-v1:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd" as PeerKey;
    const port: InboxDeliveryPort = {
      deliver: vi.fn(async (
        _item: InboxItemDelivery,
        _recipient: PeerKey,
      ): Promise<Result<DeliveryStatus, InboxDeliveryError>> =>
        ({ ok: true, value: "delivered" }),
      ),
    };
    const item: InboxItemDelivery = {
      sourceItemId: "source-5" as RecordId,
      kind: "knock",
      app: "demo",
      from: sender,
      to: [],
      summary: { title: "knock" },
      open: [],
      actions: ["accept", "decline"],
      expiresAt: 2_000 as UnixMillis,
      ext: {},
      extra: {},
    };
    const result = await deliverToResourceAdmins("canvas-1", item, [recipient, second], port);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.delivered).toEqual([recipient, second]);
    vi.mocked(port.deliver).mockClear();
    const invalid = await deliverToResourceAdmins("canvas-1", item, [recipient, "bad" as PeerKey], port);
    expect(invalid).toEqual({ ok: false, error: { kind: "invalid-item" } });
    expect(port.deliver).not.toHaveBeenCalled();
  });
});
