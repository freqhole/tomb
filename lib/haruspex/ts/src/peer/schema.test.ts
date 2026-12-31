import { describe, expect, it } from "vitest";
import type { z } from "zod";
import type { Equal, Expect } from "../testing/type-equal.js";
import type { AppEntry } from "../inbox/model.js";
import type { AppRegistration } from "./apps.js";
import { bridgeAppSchema, registeredAppSchema } from "./schema.js";

type Flat<T> = { [K in keyof T]: T[K] };
type _AppRegistration = Expect<Equal<Flat<AppRegistration>, z.infer<typeof bridgeAppSchema>>>;
type _RegisteredApp = Expect<Equal<Pick<AppEntry, "app" | "name" | "icon" | "visibility">, z.infer<typeof registeredAppSchema>>>;

describe("bridge app schemas", () => {
  it("strip unknown fields and reject null where the bridge omits a field", () => {
    expect(bridgeAppSchema.parse({ id: "a", name: "A", future: 1 })).toEqual({ id: "a", name: "A", relayUse: "use" });
    expect(registeredAppSchema.parse({ app: "a", name: "A", future: 1 })).toEqual({ app: "a", name: "A" });
    for (const field of ["description", "icon", "visibility", "relay"]) {
      expect(bridgeAppSchema.safeParse({ id: "a", name: "A", [field]: null }).success).toBe(false);
    }
    for (const field of ["icon", "visibility"]) {
      expect(registeredAppSchema.safeParse({ app: "a", name: "A", [field]: null }).success).toBe(false);
    }
  });
});

// area: chat and app data
import type { AppSend } from "./apps.js";
import type { ChatMessageStatus } from "./chat.js";
import { appSendSchema, chatMessageStatusSchema } from "./schema.js";
type _AppSend = Expect<Equal<AppSend, z.infer<typeof appSendSchema>>>;
type _ChatMessageStatus = Expect<Equal<ChatMessageStatus, z.infer<typeof chatMessageStatusSchema>>>;

// area: backup, bootstrap
type _BootstrapCapabilities = Expect<Equal<ReturnType<import("./bootstrap/bootstrap.js").Bootstrap["capabilities"]>, Readonly<z.infer<typeof import("./bootstrap/schema.js").bootstrapCapabilitiesSchema>>>>;
type _BootstrapOfferPhase = Expect<Equal<import("./bootstrap/bootstrap.js").BootstrapOffer["phase"], z.infer<typeof import("./bootstrap/schema.js").bootstrapOfferSchema>["phase"]>>;

import { inboxActionResultSchema, inboxEntrySchema, inboxPageSchema, peerEventSchema } from "./schema.js";

describe("bridge notification schemas", () => {
  it("preserves joined notification arguments and rejects an incomplete message", () => {
    const summary = { key: "inbox-notification-member-joined", values: { name: "sluggo", app: "wall", role: "viewer" } };
    const entry = {
      id: "admin-event:a", kind: "admin-event", app: "wall", summary, createdAt: 1,
      state: "unread", actions: [], target: { kind: "admin-event", id: "wall" },
    };
    expect(inboxEntrySchema.parse(entry).summary).toEqual(summary);
    expect(inboxEntrySchema.safeParse({ ...entry, summary: { key: summary.key } }).success).toBe(false);
    expect(inboxEntrySchema.safeParse({ ...entry, summary: { ...summary, values: { name: "sluggo" } } }).success).toBe(false);
  });

  it("reject null where the bridge omits a field and strip unknown keys", () => {
    const entry = {
      id: "item:a", kind: "share", summary: { key: "inbox-summary-share", values: { title: "t" } }, createdAt: 1,
      state: "unread", actions: [], target: { kind: "share", id: "a" },
    };
    expect(inboxEntrySchema.parse({ ...entry, future: 1 })).toEqual(entry);
    for (const field of ["app", "from", "resolution"]) {
      expect(inboxEntrySchema.safeParse({ ...entry, [field]: null }).success).toBe(false);
    }
    expect(inboxActionResultSchema.safeParse({ open: null }).success).toBe(false);
    expect(inboxActionResultSchema.parse({ open: [{ target: "web", url: "u", extra: 1 }] })).toEqual({ open: [{ target: "web", url: "u" }] });
    expect(inboxPageSchema.parse({ items: [entry], total: 1, next: null })).toEqual({ items: [entry], total: 1, next: null });
    expect(inboxPageSchema.safeParse({ items: [], total: 0 }).success).toBe(false);
    expect(peerEventSchema.safeParse({ type: "app.data", item: {} }).success).toBe(false);
  });
});

describe("bootstrap state schema", () => {
  const capabilities = { connectExisting: true, restore: false };
  const linking = (offer: unknown) => ({ phase: "linking", offer, capabilities });
  it("keeps the old bounds where the generated schema is looser", async () => {
    const { bootstrapStateSchema } = await import("./bootstrap/schema.js");
    const offer = { text: "t", phase: "comparing_code" };
    expect(bootstrapStateSchema.parse(linking(null))).toEqual(linking(null));
    expect(bootstrapStateSchema.parse({ ...linking(offer), future: 1 })).toEqual(linking(offer));
    expect(bootstrapStateSchema.safeParse(linking({ ...offer, words: null })).success).toBe(false);
    expect(bootstrapStateSchema.safeParse(linking({ ...offer, words: ["a"] })).success).toBe(false);
    expect(bootstrapStateSchema.safeParse(linking({ ...offer, text: "" })).success).toBe(false);
    expect(bootstrapStateSchema.safeParse({ phase: "empty", capabilities: { ...capabilities, restore: "yes" } }).success).toBe(false);
    expect(bootstrapStateSchema.safeParse({ phase: "failed", error: { reason: "seed_requires_memory" }, capabilities }).success).toBe(false);
    expect(bootstrapStateSchema.safeParse({ phase: "failed", error: { reason: "invalid_profile", field: "bio", error: "x" }, capabilities }).success).toBe(false);
  });
});

// area: backup
type _BackupState = Expect<Equal<import("./backup.js").BackupState, z.infer<typeof import("./schema.js").backupStatusSchema>["state"]>>;
type _BackupDatasetUsage = Expect<Equal<import("./backup.js").BackupDatasetUsage, Readonly<z.infer<typeof import("./schema.js").backupDatasetUsageSchema>>>>;
type _BackupRestored = Expect<Equal<import("./backup.js").BackupRestored, Readonly<z.infer<typeof import("./schema.js").backupRestoredSchema>>>>;
type _PrfUnavailable = Expect<Equal<import("./backup.js").PrfUnavailable, z.infer<typeof import("./codegen/schema.js").PrfUnavailableSchema>>>;
type _BackupReasonCode = Expect<Equal<import("./backup.js").BackupReasonCode, NonNullable<z.infer<typeof import("./schema.js").backupStatusSchema>["reason"]>["code"]>>;

describe("backup schemas", () => {
  it("keep null where rust sends null and reject null where it omits", async () => {
    const { backupStatusSchema, backupUsageSchema } = await import("./schema.js");
    const status = { state: "off", hub: null, lastOkAt: null, seq: 0, generation: 0, pending: false, reason: null };
    expect(backupStatusSchema.parse({ ...status, future: 1 })).toEqual(status);
    for (const field of ["hub", "lastOkAt", "reason"] as const) {
      const { [field]: _, ...missing } = status;
      expect(backupStatusSchema.safeParse(missing).success).toBe(false);
    }
    expect(backupStatusSchema.safeParse({ ...status, seq: -1 }).success).toBe(false);
    expect(backupStatusSchema.safeParse({ ...status, hub: "nope" }).error?.issues[0]?.message).toBe("invalid backup hub peer key");
    const hub = { hub: `ed25519-v1:${"ab".repeat(32)}`, used: 1, datasets: [] };
    expect(backupUsageSchema.parse({ hubs: [hub] }).hubs[0]).toEqual(hub);
    for (const field of ["allowed", "bundleCap"]) {
      expect(backupUsageSchema.safeParse({ hubs: [{ ...hub, [field]: null }] }).success).toBe(false);
    }
  });
});

// area: snapshot social
type _ProfileUpdateError = Expect<Equal<import("./api.js").ProfileUpdateError, z.infer<typeof import("./schema.js").profileErrorSchema>>>;
type _GroupFailureCode = Expect<Equal<Parameters<typeof import("./groups.js").groupFailure>[0], z.infer<typeof import("./schema.js").groupErrorSchema>>>;
type _TransportStatus = Expect<Equal<import("./api.js").PeerSnapshot["connection"], z.infer<typeof import("./schema.js").transportStatusSchema>>>;

describe("snapshot social schemas", () => {
  it("keep each field's strictness, defaults and refinements", async () => {
    const { avatarViewSchema, groupAvatarSchema, groupErrorSchema, peerGroupsSnapshotSchema, peerProfileSchema, versionNoticeSchema } = await import("./schema.js");
    const profile = { name: "a", avatar: null, ext: {} };
    expect(peerProfileSchema.parse(profile).status).toBeNull();
    expect(peerProfileSchema.safeParse({ ...profile, future: 1 }).success).toBe(false);
    expect(avatarViewSchema.parse({ avatarPending: true, future: 1 })).toEqual({ avatarPending: true });
    expect(avatarViewSchema.safeParse({ avatarPending: false }).success).toBe(false);
    expect(groupAvatarSchema.safeParse({ avatarPending: true, future: 1 }).success).toBe(false);
    expect(groupErrorSchema.safeParse("limit_reached").success).toBe(false);
    expect(versionNoticeSchema.safeParse({ kind: "update-required", min: "nope" }).success).toBe(false);
    const empty = { owned: [], memberOf: [], invites: [] };
    expect(peerGroupsSnapshotSchema.parse({ ...empty, future: 1 })).toEqual(empty);
  });
});

// area: snapshot rest
type Infer<T extends z.ZodType> = z.infer<T>;
type Rest = typeof import("./schema.js");
type _OutboxItem = Expect<Equal<import("./outbox.js").OutboxItem, Readonly<Infer<Rest["outboxItemSchema"]>>>>;
type _OutboxCounts = Expect<Equal<import("./outbox.js").OutboxCounts, Readonly<Infer<Rest["outboxCountsSchema"]>>>>;
type _ShareCounts = Expect<Equal<import("./shares.js").ShareCounts, Readonly<Infer<Rest["shareCountsSchema"]>>>>;
type _SettingName = Expect<Equal<import("./api.js").SettingName, Infer<Rest["settingNameSchema"]>>>;
type _SocialLimitName = Expect<Equal<import("../social/core/limits.js").SocialLimitName, Infer<Rest["limitReachedSchema"]>["limit"]>>;
type _EraseNotice = Expect<Equal<import("./api.js").EraseNotice, Readonly<Infer<Rest["eraseReportSchema"]>["notified"][number]>>>;
type _PeerFinding = Expect<Equal<import("./api.js").PeerFinding, Infer<Rest["peerFindingSchema"]>>>;
type _SealStatus = Expect<Equal<import("./core/core.js").CoreSnapshot["sealStatus"], Infer<Rest["sealStatusSchema"]>>>;
type _SealedState = Expect<Equal<import("./chat.js").SealedThread["state"], Infer<Rest["sealedThreadSchema"]>["state"]>>;
// the ts settings types are readonly all the way down, so their fields are compared one by one.
type Settings = import("./api.js").PeerSettings;
type WireSettings = Infer<Rest["peerSettingsSchema"]>;
type _SettingsKeys = Expect<Equal<keyof Settings, keyof WireSettings>>;
// a bridge answers knocks with `friends` or `off`; `anyone` is only a local peer's.
type Knocks = Exclude<Settings["knocks"], "anyone">;
type _SettingsKnocks = Expect<Equal<Knocks, WireSettings["knocks"]>>;
type _SettingLocks = Expect<Equal<keyof Settings["locks"], keyof WireSettings["locks"]>>;
type _SettingLockValues = Expect<Equal<
  { -readonly [K in keyof Settings["locks"]]-?: Exclude<NonNullable<Settings["locks"][K]>["value"], "anyone"> },
  { -readonly [K in keyof WireSettings["locks"]]-?: NonNullable<WireSettings["locks"][K]>["value"] }>>;
type _DeviceFailure = Expect<Equal<Extract<import("./api.js").PeerFailure["reason"], Infer<Rest["deviceFailureSchema"]>>, Infer<Rest["deviceFailureSchema"]>>>;

describe("snapshot rest schemas", () => {
  const key = `ed25519-v1:${"ab".repeat(32)}`;
  it("keep the outbox target message, null where rust sends null and reject null where it omits", async () => {
    const { outboxItemSchema, outboxPageSchema } = await import("./schema.js");
    const item = {
      id: "o", kind: "k", target: key, payloadRef: "p", firstSentAt: 1, attempts: 0, maxAttempts: 3,
      nextAttemptAt: null, expiresAt: 2, status: "pending",
    };
    expect(outboxItemSchema.parse({ ...item, future: 1 })).toEqual(item);
    expect(outboxItemSchema.safeParse({ ...item, target: "nope" }).error?.issues[0]?.message).toBe("invalid outbox target");
    expect(outboxItemSchema.safeParse({ ...item, lastError: null }).success).toBe(false);
    expect(outboxItemSchema.safeParse({ ...item, maxAttempts: 0 }).success).toBe(false);
    expect(outboxPageSchema.safeParse({ items: [] }).success).toBe(false);
  });

  it("keep the device and erase keys checked", async () => {
    const { deviceSetSchema, eraseReportSchema, peerSettingsSchema } = await import("./schema.js");
    expect(() => eraseReportSchema.parse({ notified: [], backup: [{ hub: "nope", outcome: "retracted" }], wiped: true }))
      .toThrow("the bridge sent an invalid peer key: nope");
    const settings = { presence: "friends", requests: "allowed", reachability: "open", locks: {} };
    expect(peerSettingsSchema.parse(settings)).toEqual({ ...settings, relay_use: {} });
    expect(peerSettingsSchema.safeParse({ ...settings, locks: { knocks: null } }).success).toBe(false);
    const device = { key, status: "active", addedBy: null, addedAt: 1, removedBy: null, removedAt: null };
    const set = { identity: key, rules: 2, retired: false, devices: [device], heads: [], rejected: [], degraded: [] };
    expect(deviceSetSchema.parse(set)).toEqual(set);
    expect(deviceSetSchema.safeParse({ ...set, devices: [{ ...device, reason: null }] }).success).toBe(false);
    expect(deviceSetSchema.safeParse({ ...set, devices: [{ ...device, addedBy: undefined }] }).success).toBe(false);
  });

  it("pass the link state through and keep only a suppressed-requests count", async () => {
    const { deviceLinkViewSchema, peerFindingSchema } = await import("./schema.js");
    const state = { phase: "scanning", offer: { nonce: "n".repeat(22) }, future: 1 };
    expect(deviceLinkViewSchema.parse({ id: "l", state, words: null }).state).toBe(state);
    expect(deviceLinkViewSchema.safeParse({ id: "l", state: { ...state, offer: { nonce: "n" } }, words: null }).success).toBe(false);
    expect(deviceLinkViewSchema.safeParse({ id: "l", state, words: ["a"] }).success).toBe(false);
    expect(peerFindingSchema.parse({ code: "requests_suppressed", detail: "d", count: 2 })).toEqual({ code: "requests_suppressed", detail: "d", count: 2 });
    expect(peerFindingSchema.parse({ code: "other", detail: "d", count: 2 })).toEqual({ code: "other", detail: "d" });
  });
});

describe("snapshot schema", () => {
  const minimal = {
    key: "k", name: "n", edges: [], pendingRequests: [], outboundRequests: [], online: [], audience: "friends", reachability: "open", findings: [],
  };

  it("accepts an older bridge's reply and keeps the fail-closed and loose fields as sent", async () => {
    const { snapshotSchema } = await import("./schema.js");
    const parsed = snapshotSchema.parse({ ...minimal, audience: "network", limits: { friends: 1 }, future: 1 });
    expect(parsed).toEqual({ ...minimal, audience: "network", limits: { friends: 1 } });
    expect(snapshotSchema.safeParse({ ...minimal, profile: { name: "n" } }).success).toBe(false);
  });

  it("accepts an explicit local app host capability without inferring one for older bridges", async () => {
    const { snapshotSchema } = await import("./schema.js");
    expect(snapshotSchema.parse(minimal)).not.toHaveProperty("localAppHosts");
    expect(snapshotSchema.parse({ ...minimal, localAppHosts: ["wall"] }).localAppHosts).toEqual(["wall"]);
    expect(snapshotSchema.safeParse({ ...minimal, localAppHosts: true }).success).toBe(false);
  });

  it("checks fields in the old order", async () => {
    const { snapshotBaseSchema } = await import("./schema.js");
    expect(Object.keys(snapshotBaseSchema.shape)).toEqual([
      "key", "deviceKey", "connection", "name", "edges", "pendingRequests", "outboundRequests", "online", "audience", "reachability",
      "settings", "access", "localAppHosts", "limits", "outbox", "inbox", "shares", "findings", "groups", "chat", "sealStatus", "sealed", "groupAvatars",
      "appVisibility", "reactions", "deviceOps", "deviceLink", "wipe", "devices", "registeredApps", "mutualFriends", "friendHostedApps",
    ]);
    const parsed = snapshotBaseSchema.safeParse({ ...minimal, name: 1, findings: 1 });
    expect(parsed.success ? [] : parsed.error.issues.map((issue) => issue.path.join("."))).toEqual(["name", "findings"]);
  });
});
