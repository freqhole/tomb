import { defaultSocialPolicy } from "../social/policy/defaults.js";
import { exactResult, metadataEqual, scopeEqual, validateMergeRecord, validateScope } from "./rows.js";
import { KnockConflictError, KnockMergeConflictError } from "./types.js";
import type {
  CreateKnockInput,
  KnockDecision,
  KnockPolicyResult,
  KnockRecord,
  KnockStore,
} from "./types.js";

interface MemoryKnock extends KnockRecord {
  claimId?: string;
  claimState?: "not_started" | "may_have_started";
  claimDecision?: KnockDecision;
  finalResult?: KnockPolicyResult;
}

function copy<T>(value: T): T {
  return structuredClone(value);
}

function record(row: MemoryKnock): KnockRecord {
  const { claimId: _claimId, claimState: _claimState, claimDecision: _claimDecision, finalResult: _finalResult, ...value } = row;
  return copy(value);
}

export function createMemoryKnockStore(): KnockStore {
  const records = new Map<string, MemoryKnock>();
  const deleted = new Set<string>();
  const retryMs = defaultSocialPolicy().knock.retryAfterHours * 60 * 60 * 1000;

  function checkRetry(nodeId: string, scope: KnockRecord["scope"]): boolean {
    const latestDenial = [...records.values()]
      .filter((row) => row.nodeId === nodeId && row.status === "denied" &&
        row.processedAt !== undefined && scopeEqual(row.scope, scope))
      .reduce<number | undefined>((latest, row) =>
        latest === undefined || row.processedAt! > latest ? row.processedAt : latest, undefined);
    return latestDenial === undefined || Date.now() - latestDenial >= retryMs;
  }

  return {
    async createKnock(input: CreateKnockInput) {
      validateScope(input.scope);
      const id = input.id ?? crypto.randomUUID();
      if (deleted.has(id)) throw new Error(`knock ${id} was deleted and its id cannot be reused`);
      const existing = records.get(id);
      if (existing) {
        if (
          existing.status === "pending" && existing.nodeId === input.nodeId &&
          existing.direction === input.direction && scopeEqual(existing.scope, input.scope) &&
          existing.message === (input.message ?? "") &&
          metadataEqual(existing.metadata, input.metadata)
        ) return record(existing);
        throw new Error(`knock ${id} conflicts with existing content or terminal state`);
      }
      if ([...records.values()].some((row) =>
        row.status === "pending" && row.nodeId === input.nodeId && scopeEqual(row.scope, input.scope),
      ) || !checkRetry(input.nodeId, input.scope)) {
        throw new KnockConflictError(input.nodeId, input.scope);
      }
      const created: MemoryKnock = {
        id,
        nodeId: input.nodeId,
        direction: input.direction,
        scope: copy(input.scope),
        message: input.message ?? "",
        status: "pending",
        createdAt: input.createdAt ?? Date.now(),
        decisions: [],
        ...(input.metadata === undefined ? {} : { metadata: copy(input.metadata) }),
      };
      records.set(id, created);
      return record(created);
    },

    async mergeKnock(input) {
      validateMergeRecord(input);
      if (deleted.has(input.id)) throw new Error(`knock ${input.id} was deleted and its id cannot be reused`);
      const existing = records.get(input.id);
      if (existing) {
        if (
          existing.nodeId !== input.nodeId || existing.direction !== input.direction ||
          !scopeEqual(existing.scope, input.scope)
        ) throw new KnockMergeConflictError(input.id);
        return false;
      }
      if (input.direction !== "inbound") throw new Error("only inbound knocks can be merged");
      if ([...records.values()].some((row) =>
        row.status === "pending" && row.nodeId === input.nodeId && scopeEqual(row.scope, input.scope),
      )) return false;
      if (!checkRetry(input.nodeId, input.scope)) throw new KnockConflictError(input.nodeId, input.scope);
      records.set(input.id, {
        ...copy(input),
        direction: "inbound",
        status: "pending",
        decisions: [],
      });
      return true;
    },

    async replacePendingText(id, message, metadata) {
      const found = records.get(id);
      if (
        deleted.has(id) || !found || found.direction !== "inbound" || found.status !== "pending" ||
        found.dismissedAt !== undefined || found.claimId !== undefined
      ) return false;
      const { metadata: _old, ...rest } = found;
      records.set(id, { ...rest, message, ...(metadata === undefined ? {} : { metadata: copy(metadata) }) });
      return true;
    },

    async getKnock(id) {
      const found = records.get(id);
      return found ? record(found) : null;
    },

    async listPending() {
      return [...records.values()]
        .filter((row) => row.status === "pending" && row.dismissedAt === undefined)
        .sort((a, b) => b.createdAt - a.createdAt)
        .map(record);
    },

    async listAll() {
      return [...records.values()].sort((a, b) => b.createdAt - a.createdAt).map(record);
    },

    async findByNodeId(nodeId) {
      const found = [...records.values()].filter((row) => row.nodeId === nodeId)
        .sort((a, b) => b.createdAt - a.createdAt)[0];
      return found ? record(found) : null;
    },

    async recordDecision(id, decision, patch) {
      const found = records.get(id);
      if (!found) throw new Error(`knock ${id} not found`);
      if (found.direction !== "outbound") throw new Error(`direct inbound status is not allowed for knock ${id}`);
      if (found.status !== "pending") throw new Error(`knock ${id} is already terminal`);
      if (decision.outcome !== "accepted" && decision.outcome !== "denied") {
        throw new Error(`invalid outbound decision for knock ${id}`);
      }
      const updated: MemoryKnock = {
        ...found,
        status: decision.outcome,
        processedAt: decision.at,
        processedBy: decision.byNodeId,
        decisions: [...found.decisions, copy(decision)],
        grantedResourceIds: patch?.grantedResourceIds ?? found.grantedResourceIds,
      };
      records.set(id, updated);
      return record(updated);
    },

    async claimDecision(id, decision) {
      if (decision.outcome !== "accepted" || decision.grantedRole !== undefined) {
        throw new Error("claimDecision requires an unprefilled acceptance decision");
      }
      const found = records.get(id);
      if (!found) throw new Error(`knock ${id} not found`);
      if (
        found.direction !== "inbound" || found.status !== "pending" ||
        found.dismissedAt !== undefined || found.claimId !== undefined
      ) return null;
      const claimId = crypto.randomUUID();
      records.set(id, { ...found, claimId, claimState: "not_started", claimDecision: copy(decision) });
      return claimId;
    },

    async markMayHaveStarted(id, claimId) {
      const found = records.get(id);
      if (found?.claimId !== claimId || found.claimState !== "not_started") return false;
      records.set(id, { ...found, claimState: "may_have_started" });
      return true;
    },

    async completeDecision(id, claimId, result) {
      const found = records.get(id);
      if (!found || found.claimId !== claimId) throw new Error(`knock ${id} does not have claim ${claimId}`);
      if (found.status === "accepted") {
        if (found.finalResult && exactResult(found.finalResult, result)) return record(found);
        throw new Error(`knock ${id} claim or result mismatch`);
      }
      if (
        found.direction !== "inbound" || found.status !== "pending" ||
        found.claimState !== "may_have_started" || !found.claimDecision
      ) throw new Error(`knock ${id} claim is not in may_have_started state`);
      const decision = {
        ...found.claimDecision,
        ...(result.grantedRole === undefined ? {} : { grantedRole: result.grantedRole }),
      };
      const updated: MemoryKnock = {
        ...found,
        status: "accepted",
        processedAt: decision.at,
        processedBy: decision.byNodeId,
        decisions: [...found.decisions, decision],
        grantedResourceIds: copy(result.grantedResourceIds),
        finalResult: copy(result),
      };
      records.set(id, updated);
      return record(updated);
    },

    async denyDecision(id, decision) {
      if (decision.outcome !== "denied" || decision.grantedRole !== undefined) {
        throw new Error("denial must not contain a granted role");
      }
      const found = records.get(id);
      if (!found) throw new Error(`knock ${id} not found`);
      if (
        found.direction !== "inbound" || found.status !== "pending" ||
        found.dismissedAt !== undefined || found.claimId !== undefined
      ) throw new Error(`knock ${id} cannot be denied`);
      const updated: MemoryKnock = {
        ...found,
        status: "denied",
        processedAt: decision.at,
        processedBy: decision.byNodeId,
        decisions: [...found.decisions, copy(decision)],
      };
      records.set(id, updated);
      return record(updated);
    },

    async ignoreKnock(id) {
      const found = records.get(id);
      if (!found) throw new Error(`knock ${id} not found`);
      if (
        found.direction !== "inbound" || found.status !== "pending" ||
        found.claimId !== undefined
      ) throw new Error(`knock ${id} cannot be ignored`);
      const updated = { ...found, dismissedAt: Date.now() };
      records.set(id, updated);
      return record(updated);
    },

    async listQuarantinedKnocks() {
      return [];
    },

    async deleteKnock(id) {
      const found = records.get(id);
      if (found?.status === "pending" && found.claimId !== undefined) {
        throw new Error(`knock ${id} has a durable claim and cannot be deleted`);
      }
      records.delete(id);
      deleted.add(id);
    },
  };
}
