import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import { acceptKnock, denyKnock, ignoreKnock } from "./responder.js";
import type {
  CreateKnockInput,
  KnockDecision,
  KnockPolicy,
  KnockRecord,
  KnockScope,
  KnockStore,
} from "./types.js";

const lifecycle = JSON.parse(
  readFileSync(new URL("../../../rust/fixtures/knock/k1-lifecycle.json", import.meta.url), "utf8"),
) as {
  events: Array<{
    name: string;
    knock_id: string;
    result: string;
    effect?: string;
    granted_role?: string;
  }>;
};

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
  const claimDecisions = new Map<string, KnockDecision>();
  const finalResults = new Map<string, { grantedRole?: string; grantedResourceIds?: string[] }>();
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
      claimDecisions.set(id, decision);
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
      if (record.status === "accepted") {
        const saved = finalResults.get(id);
        if (saved && JSON.stringify(saved) === JSON.stringify(result)) return record;
        throw new Error("mismatched final result");
      }
      const claim = claimDecisions.get(id)!;
      const decision = { ...claim, ...(result.grantedRole !== undefined ? { grantedRole: result.grantedRole } : {}) };
      const updated: KnockRecord = {
        ...record,
        status: decision.outcome,
        processedAt: decision.at,
        processedBy: decision.byNodeId,
        decisions: [...record.decisions, decision],
        grantedResourceIds: result.grantedResourceIds,
      };
      finalResults.set(id, result);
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
      if (
        !record ||
        record.direction !== "inbound" ||
        record.status !== "pending" ||
        claimIds.has(id)
      ) throw new Error("cannot ignore");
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

const REQUESTER_NODE_ID = "ab".repeat(32);
const RESPONDER_NODE_ID = "cd".repeat(32);
const browseScope: KnockScope = { kind: "browse" };

async function createInbound(store: KnockStore, id: string): Promise<KnockRecord> {
  return store.createKnock({
    id,
    nodeId: REQUESTER_NODE_ID,
    direction: "inbound",
    scope: browseScope,
  });
}

describe("acceptKnock", () => {
  it("allows only the first concurrent responder to run its effect", async () => {
    const event = fixtureEvent("first responder wins");
    expect(event.result).toBe("exactly_one_claim");
    const store = makeStore();
    const record = await createInbound(store, event.knock_id);
    const policy: KnockPolicy = vi.fn().mockResolvedValue({ grantedRole: "member" });

    const attempts = await Promise.allSettled([
      acceptKnock(store, record.id, policy, RESPONDER_NODE_ID),
      acceptKnock(store, record.id, policy, "another-responder"),
    ]);

    expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter((attempt) => attempt.status === "rejected")).toHaveLength(1);
    expect(policy).toHaveBeenCalledTimes(1);
    expect((await store.getKnock(record.id))?.decisions).toHaveLength(1);
  });

  it("retains uncertainty after a failed effect", async () => {
    const failedEffect = fixtureEvent("failed effect retains uncertainty");
    expect(failedEffect.result).toBe("may_have_started_retained");
    expect(failedEffect.effect).toBe("fails");
    const store = makeStore();
    const record = await createInbound(store, failedEffect.knock_id);
    const error = new Error("policy failed");

    await expect(
      acceptKnock(store, record.id, () => {
        throw error;
      }, RESPONDER_NODE_ID),
    ).rejects.toMatchObject({ cause: error });
    expect((await store.getKnock(record.id))?.status).toBe("pending");
    expect((await store.getKnock(record.id))?.decisions).toEqual([]);

    await expect(
      acceptKnock(store, record.id, () => ({ grantedRole: "member" }), RESPONDER_NODE_ID),
    ).rejects.toThrow(/already has a decision/);
  });

  it("throws for an unknown knock id without invoking the policy", async () => {
    const store = makeStore();
    const policy: KnockPolicy = vi.fn();

    await expect(acceptKnock(store, "nope", policy, RESPONDER_NODE_ID)).rejects.toThrow();
    expect(policy).not.toHaveBeenCalled();
  });
});

describe("denyKnock", () => {
  it("records a generic denial without a public reason", async () => {
    const event = fixtureEvent("decline privacy");
    expect(event.result).toBe("declined_with_no_public_reason");
    const store = makeStore();
    const record = await createInbound(store, event.knock_id);

    const updated = await denyKnock(store, record.id, RESPONDER_NODE_ID);

    expect(updated.status).toBe("denied");
    expect(updated.decisions).toEqual([
      { byNodeId: RESPONDER_NODE_ID, outcome: "denied", at: updated.processedAt },
    ]);
  });

  describe("ignoreKnock", () => {
    it("dismisses locally without changing status or recording a public decision", async () => {
      const store = makeStore();
      const record = await createInbound(store, "ignored-knock");

      const ignored = await ignoreKnock(store, record.id);

      expect(ignored).toMatchObject({
        status: "pending",
        dismissedAt: expect.any(Number),
        decisions: [],
      });
      expect(await store.listPending()).toEqual([]);
      expect(await store.listAll()).toEqual([ignored]);
    });
  });

  it("throws for an unknown knock id", async () => {
    await expect(denyKnock(makeStore(), "nope", RESPONDER_NODE_ID)).rejects.toThrow();
  });
});
