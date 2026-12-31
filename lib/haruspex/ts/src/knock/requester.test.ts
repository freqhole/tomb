import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import { checkKnockStatus, requesterStatus, requesterStatusReply, sendKnock } from "./requester.js";
import type {
  CreateKnockInput,
  KnockRecord,
  KnockScope,
  KnockStatus,
  KnockStatusReply,
  KnockStore,
  KnockTransport,
} from "./types.js";

const lifecycle = JSON.parse(
  readFileSync(new URL("../../../rust/fixtures/knock/k1-lifecycle.json", import.meta.url), "utf8"),
) as { events: Array<{ name: string; knock_id: string; result: string }> };
const requesterStatuses = JSON.parse(
  readFileSync(new URL("../../../rust/fixtures/knock/requester-status.json", import.meta.url), "utf8"),
) as Array<{ stored: KnockStatus; requester: KnockStatusReply["status"] }>;

function fixtureEvent(name: string) {
  const event = lifecycle.events.find((item) => item.name === name);
  if (!event) throw new Error(`missing lifecycle fixture event: ${name}`);
  return event;
}

function makeStore(): KnockStore {
  const records = new Map<string, KnockRecord>();
  const deletedIds = new Set<string>();
  const claimIds = new Map<string, string>();
  const claimStates = new Map<string, "not_started" | "may_have_started">();
  const quarantined = new Set<string>();
  let nextId = 0;

  return {
    async createKnock(input: CreateKnockInput) {
      if (input.id && deletedIds.has(input.id)) throw new Error("deleted knock id cannot be reused");
      const duplicate = [...records.values()].some(
        (record) =>
          record.nodeId === input.nodeId &&
          record.status === "pending" &&
          JSON.stringify(record.scope) === JSON.stringify(input.scope),
      );
      if (duplicate) throw new Error("pending knock already exists");
      const record: KnockRecord = {
        id: input.id ?? `generated-${++nextId}`,
        nodeId: input.nodeId,
        direction: input.direction,
        scope: input.scope,
        message: input.message ?? "",
        status: "pending",
        createdAt: input.createdAt ?? 1,
        decisions: [],
        ...(input.metadata ? { metadata: input.metadata } : {}),
      };
      records.set(record.id, record);
      return record;
    },
    async replacePendingText() {
      return false;
    },
    async mergeKnock(record) {
      if (
        (record.direction !== "inbound" && record.direction !== "outbound") ||
        record.status !== "pending" ||
        !Array.isArray(record.decisions) ||
        record.decisions.length !== 0 ||
        record.processedAt !== undefined ||
        record.processedBy !== undefined ||
        record.grantedResourceIds !== undefined
      ) throw new Error("ineligible knock merge record");
      if (deletedIds.has(record.id)) throw new Error("deleted knock id cannot be reused");

      const scopeIdentity = (scope: KnockScope) => {
        switch (scope.kind) {
          case "account":
            return JSON.stringify(["account", scope.requestedUsername ?? ""]);
          case "browse":
            return JSON.stringify(["browse"]);
          case "resource":
            return JSON.stringify(["resource", scope.resourceId, scope.requestedRole ?? ""]);
        }
      };
      const existing = records.get(record.id);
      if (existing) {
        if (
          existing.nodeId !== record.nodeId ||
          existing.direction !== record.direction ||
          scopeIdentity(existing.scope) !== scopeIdentity(record.scope)
        ) throw new Error("knock merge id conflicts with existing identity");
        return false;
      }
      if (record.direction !== "inbound") throw new Error("only inbound knocks can be merged");

      const matching = [...records.values()].filter(
        (saved) =>
          saved.nodeId === record.nodeId &&
          scopeIdentity(saved.scope) === scopeIdentity(record.scope),
      );
      if (matching.some((saved) => saved.status === "pending")) return false;
      const latestDenial = matching
        .filter((saved) => saved.status === "denied")
        .sort((a, b) => (b.processedAt ?? 0) - (a.processedAt ?? 0))[0];
      if (
        latestDenial?.processedAt !== undefined &&
        Date.now() - latestDenial.processedAt < 86_400_000
      ) throw new Error("knock denial retry window has not elapsed");

      records.set(record.id, {
        id: record.id,
        nodeId: record.nodeId,
        direction: "inbound",
        scope: record.scope,
        message: record.message,
        status: "pending",
        createdAt: record.createdAt,
        decisions: [],
        ...(record.metadata !== undefined ? { metadata: record.metadata } : {}),
      });
      return true;
    },
    async getKnock(id) {
      return records.get(id) ?? null;
    },
    async listPending() {
      return [...records.values()].filter(
        (record) => record.status === "pending" && record.dismissedAt === undefined,
      );
    },
    async listAll() {
      return [...records.values()];
    },
    async findByNodeId(nodeId) {
      return [...records.values()].find((record) => record.nodeId === nodeId) ?? null;
    },
    async recordDecision(id, decision, patch) {
      const record = records.get(id);
      if (!record) throw new Error(`knock ${id} not found`);
      const updated: KnockRecord = {
        ...record,
        status: decision.outcome,
        processedAt: decision.at,
        processedBy: decision.byNodeId,
        decisions: [...record.decisions, decision],
        ...(patch?.grantedResourceIds
          ? { grantedResourceIds: patch.grantedResourceIds }
          : {}),
      };
      records.set(id, updated);
      return updated;
    },
    async claimDecision(id, decision) {
      const record = records.get(id);
      if (
        !record ||
        record.direction !== "inbound" ||
        record.status !== "pending" ||
        quarantined.has(id) ||
        claimIds.has(id) ||
        decision.outcome !== "accepted" ||
        decision.grantedRole !== undefined
      ) return null;
      const claimId = `claim-${id}`;
      claimIds.set(id, claimId);
      claimStates.set(id, "not_started");
      return claimId;
    },
    async markMayHaveStarted(id, claimId) {
      if (claimIds.get(id) !== claimId || claimStates.get(id) !== "not_started") return false;
      claimStates.set(id, "may_have_started");
      return true;
    },
    async completeDecision(id, claimId, result) {
      const record = records.get(id);
      if (!record || claimIds.get(id) !== claimId || claimStates.get(id) !== "may_have_started") {
        throw new Error("claim not found");
      }
      const decision = {
        byNodeId: "responder",
        outcome: "accepted" as const,
        ...(result.grantedRole !== undefined ? { grantedRole: result.grantedRole } : {}),
        at: 1,
      };
      const updated: KnockRecord = {
        ...record,
        status: decision.outcome,
        processedAt: decision.at,
        processedBy: decision.byNodeId,
        decisions: [...record.decisions, decision],
        grantedResourceIds: result.grantedResourceIds,
      };
      records.set(id, updated);
      return updated;
    },
    async denyDecision(id, decision) {
      const record = records.get(id);
      if (!record || record.direction !== "inbound" || record.status !== "pending" || claimIds.has(id)) {
        throw new Error("cannot deny");
      }
      const updated = {
        ...record,
        status: "denied" as const,
        processedAt: decision.at,
        processedBy: decision.byNodeId,
        decisions: [...record.decisions, decision],
      };
      records.set(id, updated);
      return updated;
    },
    async ignoreKnock(id) {
      const record = records.get(id);
      if (!record || record.direction !== "inbound" || record.status !== "pending") {
        throw new Error("cannot ignore");
      }
      const updated = { ...record, dismissedAt: 1 };
      records.set(id, updated);
      return updated;
    },
    async listQuarantinedKnocks() {
      return [...records.values()].filter((record) => quarantined.has(record.id));
    },
    async deleteKnock(id) {
      records.delete(id);
      deletedIds.add(id);
    },
  };
}

const NODE_ID = "ab".repeat(32);
const browseScope: KnockScope = { kind: "browse" };

function makeTransport(overrides: Partial<KnockTransport> = {}): KnockTransport {
  return {
    sendKnock: vi.fn(async (_nodeId: string, request) => ({
      knockId: request.knockId,
      ackerNodeId: "responder-node",
    })),
    checkKnockStatus: vi.fn(
      async (_nodeId: string, request): Promise<KnockStatusReply> => ({
        knockId: request.knockId,
        status: "pending",
      }),
    ),
    ...overrides,
  };
}

describe("sendKnock", () => {
  it("uses the fixture id and keeps a relayed acknowledgement separate from the decision", async () => {
    const event = fixtureEvent("stable id retry");
    expect(event.result).toBe("same_record");
    const request = {
      knockId: event.knock_id,
      scope: browseScope,
      message: "hi",
    };
    const store = makeStore();
    const ack = {
      knockId: request.knockId,
      ackerNodeId: "relay-node",
      resourceId: "canvas-1",
    };
    const transport = makeTransport({
      sendKnock: vi.fn().mockResolvedValue(ack),
    });

    const result = await sendKnock(store, transport, NODE_ID, request);

    expect(result.record.id).toBe(event.knock_id);
    expect((await store.getKnock(event.knock_id))?.id).toBe(event.knock_id);
    expect(result.record.status).toBe("pending");
    expect(result.deliveryAck).toEqual(ack);
    expect(result.record.decisions).toEqual([]);
    expect(transport.sendKnock).toHaveBeenCalledWith(NODE_ID, request);
  });

  it("persists app qualification and carries it through status checks", async () => {
    const request = {
      knockId: "app-knock",
      scope: { kind: "resource", resourceId: "wall" } as const,
      app: "wall",
    };
    const store = makeStore();
    const transport = makeTransport({
      checkKnockStatus: vi.fn().mockResolvedValue({ knockId: "app-knock", status: "accepted", app: "wall" }),
    });

    const sent = await sendKnock(store, transport, NODE_ID, request);
    expect(sent.record.metadata).toEqual({ app: "wall" });
    await checkKnockStatus(store, transport, sent.record.id);

    expect(transport.checkKnockStatus).toHaveBeenCalledWith(NODE_ID, expect.objectContaining(request));
    await expect(checkKnockStatus(store, makeTransport({
      checkKnockStatus: vi.fn().mockResolvedValue({ knockId: "app-knock", status: "accepted", app: "other" }),
    }), sent.record.id)).rejects.toThrow("status reply app does not match the knock");
  });

  it("discards an acknowledgement for a different knock id without resolving the request", async () => {
    const store = makeStore();
    const transport = makeTransport({
      sendKnock: vi.fn().mockResolvedValue({
        knockId: "a-different-knock",
        ackerNodeId: "relay-node",
      }),
    });

    const result = await sendKnock(store, transport, NODE_ID, {
      knockId: "requested-knock",
      scope: browseScope,
    });

    expect(result.deliveryAck).toBeNull();
    expect(result.record.status).toBe("pending");
    expect(result.record.decisions).toEqual([]);
  });

  it("leaves a pending record and returns a null acknowledgement on delivery failure", async () => {
    const event = fixtureEvent("pending never expires");
    expect(event.result).toBe("still_pending");
    const store = makeStore();
    const transport = makeTransport({
      sendKnock: vi.fn().mockRejectedValue(new Error("peer unreachable")),
    });

    const result = await sendKnock(store, transport, NODE_ID, {
      knockId: event.knock_id,
      scope: browseScope,
    });

    expect(result.record.status).toBe("pending");
    expect(result.deliveryAck).toBeNull();
    expect(result.record.decisions).toEqual([]);
  });

  it("propagates the conflict when a pending knock already exists", async () => {
    const store = makeStore();
    const transport = makeTransport();
    const first = await sendKnock(store, transport, NODE_ID, {
      knockId: "first",
      scope: browseScope,
    });

    await expect(
      sendKnock(store, transport, NODE_ID, { knockId: "second", scope: browseScope }),
    ).rejects.toThrow();
    expect(first.record.status).toBe("pending");
  });
});

describe("checkKnockStatus", () => {
  it("applies a generic decline without exposing a reason", async () => {
    const event = fixtureEvent("decline privacy");
    expect(event.result).toBe("declined_with_no_public_reason");
    const store = makeStore();
    const transport = makeTransport();
    await sendKnock(store, transport, NODE_ID, {
      knockId: event.knock_id,
      scope: browseScope,
    });

    transport.checkKnockStatus = vi.fn().mockResolvedValue({
      knockId: event.knock_id,
      status: "declined",
      grantedRole: "admin",
    });

    const updated = await checkKnockStatus(store, transport, event.knock_id);

    expect(updated.status).toBe("denied");
    expect(updated.decisions).toHaveLength(1);
    expect(updated.decisions[0].grantedRole).toBeUndefined();
    expect(transport.checkKnockStatus).toHaveBeenCalledWith(
      NODE_ID,
      expect.objectContaining({ knockId: event.knock_id }),
    );
  });

  it("accepts a legacy denied protocol status without copying private fields", async () => {
    const store = makeStore();
    const transport = makeTransport();
    await sendKnock(store, transport, NODE_ID, { knockId: "legacy", scope: browseScope });
    transport.checkKnockStatus = vi.fn().mockResolvedValue({
      knockId: "legacy", status: "denied", grantedRole: "admin", reason: "private",
    });

    const record = await checkKnockStatus(store, transport, "legacy");
    expect(record.status).toBe("denied");
    expect(record.decisions[0]).not.toHaveProperty("grantedRole");
    expect(record.decisions[0]).not.toHaveProperty("reason");
  });

  it("does not record a pending status reply", async () => {
    const store = makeStore();
    const transport = makeTransport();
    const result = await sendKnock(store, transport, NODE_ID, {
      knockId: "still-pending",
      scope: browseScope,
    });

    const updated = await checkKnockStatus(store, transport, result.record.id);

    expect(updated.status).toBe("pending");
    expect(updated.decisions).toEqual([]);
  });

  it("throws for an unknown knock id", async () => {
    await expect(checkKnockStatus(makeStore(), makeTransport(), "nope")).rejects.toThrow();
  });

  it("does not poll or change an inbound knock", async () => {
    const store = makeStore();
    const transport = makeTransport();
    const record = await store.createKnock({
      id: "inbound", nodeId: NODE_ID, direction: "inbound", scope: browseScope,
    });
    const check = vi.spyOn(transport, "checkKnockStatus");

    await expect(checkKnockStatus(store, transport, record.id))
      .rejects.toThrow("cannot check requester status for an inbound knock");
    expect(check).not.toHaveBeenCalled();
    expect(await store.getKnock(record.id)).toEqual(record);
  });

  it("uses the shared requester-visible status projection", () => {
    for (const { stored, requester } of requesterStatuses) {
      expect(requesterStatus(stored)).toBe(requester);
    }
    expect(() => requesterStatus("future" as KnockStatus)).toThrow(TypeError);
  });

  it("omits local actor, decision details and metadata from a decline reply", async () => {
    const store = makeStore();
    const record = await store.createKnock({
      id: "private", nodeId: NODE_ID, direction: "inbound", scope: browseScope,
      metadata: { reason: "private" },
    });
    const denied = await store.denyDecision(record.id, {
      byNodeId: "admin", outcome: "denied", at: 1,
    });
    expect(requesterStatusReply(denied)).toEqual({ knockId: "private", status: "declined" });
  });

  it("echoes only app qualification in the status reply", async () => {
    const store = makeStore();
    const record = await store.createKnock({
      id: "app-private", nodeId: NODE_ID, direction: "inbound", scope: { kind: "resource", resourceId: "wall" },
      metadata: { app: "wall", reason: "private" },
    });
    const denied = await store.denyDecision(record.id, { byNodeId: "admin", outcome: "denied", at: 1 });
    expect(requesterStatusReply(denied)).toEqual({ knockId: "app-private", status: "declined", app: "wall" });
  });

  it("does not build requester-visible replies from outbound records", async () => {
    const store = makeStore();
    const { record } = await sendKnock(store, makeTransport(), NODE_ID, {
      knockId: "outbound", scope: browseScope,
    });

    expect(() => requesterStatusReply(record))
      .toThrow("cannot build a requester status reply for an outbound knock");
    expect(await store.getKnock(record.id)).toEqual(record);
  });

  it("retries transport failures with backoff and the same request id", async () => {
    const store = makeStore();
    const transport = makeTransport();
    await sendKnock(store, transport, NODE_ID, { knockId: "retry", scope: browseScope });
    const check = vi.fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ knockId: "retry", status: "pending" });
    transport.checkKnockStatus = check;
    const sleep = vi.fn().mockResolvedValue(undefined);
    const record = await checkKnockStatus(store, transport, "retry", {
      retries: 1, backoffMs: 42, sleep,
    });
    expect(record.status).toBe("pending");
    expect(check).toHaveBeenCalledTimes(2);
    expect(check.mock.calls[0][1].knockId).toBe("retry");
    expect(check.mock.calls[1][1].knockId).toBe("retry");
    expect(sleep).toHaveBeenCalledWith(42);
  });

  it("does not retry a status reply when persistence fails", async () => {
    const store = makeStore();
    const transport = makeTransport();
    await sendKnock(store, transport, NODE_ID, { knockId: "uncertain", scope: browseScope });
    const failure = new Error("status write failed");
    const check = vi.fn().mockResolvedValue({ knockId: "uncertain", status: "accepted" });
    transport.checkKnockStatus = check;
    vi.spyOn(store, "recordDecision").mockRejectedValue(failure);
    const sleep = vi.fn();

    await expect(checkKnockStatus(store, transport, "uncertain", { retries: 2, sleep }))
      .rejects.toBe(failure);
    expect(check).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("rejects unknown status replies without retrying", async () => {
    const store = makeStore();
    const transport = makeTransport();
    await sendKnock(store, transport, NODE_ID, { knockId: "unknown", scope: browseScope });
    const check = vi.fn().mockResolvedValue({ knockId: "unknown", status: "future" });
    transport.checkKnockStatus = check;

    await expect(checkKnockStatus(store, transport, "unknown", { retries: 2 }))
      .rejects.toThrow("invalid requester knock status");
    expect(check).toHaveBeenCalledTimes(1);
    expect((await store.getKnock("unknown"))?.status).toBe("pending");
  });

  it.each(["owner", "ADMIN", "", " member "])(
    "rejects an unknown granted role %j without recording a decision",
    async (role) => {
      const store = makeStore();
      const transport = makeTransport();
      await sendKnock(store, transport, NODE_ID, { knockId: "bad-role", scope: browseScope });
      transport.checkKnockStatus = vi.fn().mockResolvedValue({
        knockId: "bad-role", status: "accepted", grantedRole: role,
      });

      await expect(checkKnockStatus(store, transport, "bad-role"))
        .rejects.toThrow("invalid granted knock role");
      expect((await store.getKnock("bad-role"))?.decisions).toEqual([]);
    },
  );

  it("normalizes a null granted role to an absent value", async () => {
    const store = makeStore();
    const transport = makeTransport();
    await sendKnock(store, transport, NODE_ID, { knockId: "null-role", scope: browseScope });
    transport.checkKnockStatus = vi.fn().mockResolvedValue({
      knockId: "null-role", status: "accepted", grantedRole: null,
    });

    const record = await checkKnockStatus(store, transport, "null-role");
    expect(record.status).toBe("accepted");
    expect(record.decisions[0]).not.toHaveProperty("grantedRole");
  });
});
