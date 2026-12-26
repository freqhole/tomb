// pure knock row helpers: scope keys and validation, merge checks, row codec.

import type { KnockDecision, KnockPolicyResult, KnockRecord, KnockScope } from "./types.js";
import { assertUnreachable } from "../exhaustive.js";

export type ClaimState = "not_started" | "may_have_started";

export interface KnockRow extends KnockRecord {
  scopeKey: string;
  __haruspexK1Quarantined?: true;
  __haruspexK1ClaimId?: string;
  __haruspexK1ClaimState?: ClaimState;
  __haruspexK1ClaimDecision?: KnockDecision;
  __haruspexK1FinalResult?: KnockPolicyResult;
}

export function scopeKey(scope: KnockScope): string {
  switch (scope.kind) {
    case "account":
      return JSON.stringify(["account", scope.requestedUsername ?? ""]);
    case "browse":
      return JSON.stringify(["browse"]);
    case "resource":
      return JSON.stringify(["resource", scope.resourceId, scope.requestedRole ?? ""]);
    default:
      return assertUnreachable(scope, "knock scope kind");
  }
}

export function validateScope(scope: unknown): asserts scope is KnockScope {
  if (!scope || typeof scope !== "object") {
    throw new Error("invalid stored knock scope");
  }
  const candidate = scope as Partial<KnockScope>;
  if (candidate.kind === "account") {
    const account = candidate as { kind: "account"; requestedUsername?: unknown };
    if (account.requestedUsername !== undefined && typeof account.requestedUsername !== "string") {
      throw new Error("invalid stored knock account scope");
    }
  } else if (candidate.kind === "browse") {
    return;
  } else if (candidate.kind === "resource") {
    const resource = candidate as { kind: "resource"; resourceId?: unknown; requestedRole?: unknown };
    if (typeof resource.resourceId !== "string") {
      throw new Error("invalid stored knock resource scope");
    }
    if (resource.requestedRole !== undefined && typeof resource.requestedRole !== "string") {
      throw new Error("invalid stored knock resource role");
    }
  } else {
    throw new Error("invalid stored knock scope");
  }
}

export function validateMergeRecord(record: KnockRecord): void {
  if (!record || typeof record !== "object") {
    throw new Error("invalid knock merge record");
  }
  if (typeof record.id !== "string" || record.id.length === 0) {
    throw new Error("knock merge record requires an id");
  }
  if (typeof record.nodeId !== "string" || record.nodeId.length === 0) {
    throw new Error("knock merge record requires a node id");
  }
  if (record.direction !== "inbound" && record.direction !== "outbound") {
    throw new Error("invalid knock merge direction");
  }
  if (record.status !== "pending") {
    throw new Error("only pending knocks can be merged");
  }
  if (!Array.isArray(record.decisions) || record.decisions.length !== 0) {
    throw new Error("knock merge record cannot contain decisions");
  }
  if (record.processedAt !== undefined || record.processedBy !== undefined) {
    throw new Error("knock merge record cannot contain a processed timestamp or actor");
  }
  if (record.dismissedAt !== undefined) {
    throw new Error("knock merge record cannot contain a local dismissal");
  }
  if (record.grantedResourceIds !== undefined) {
    throw new Error("knock merge record cannot contain granted resource ids");
  }
  if (typeof record.message !== "string") {
    throw new Error("knock merge record requires a message");
  }
  if (typeof record.createdAt !== "number" || !Number.isFinite(record.createdAt)) {
    throw new Error("knock merge record requires a finite creation timestamp");
  }
  validateScope(record.scope);
}

export function scopeEqual(a: KnockScope, b: KnockScope): boolean {
  validateScope(a);
  validateScope(b);
  return scopeKey(a) === scopeKey(b);
}

export function latestDenialAt(rows: KnockRow[], scope: KnockScope): number | undefined {
  let latest: number | undefined;
  for (const row of rows) {
    if (!scopeEqual(row.scope, scope)) continue;
    if (!Number.isSafeInteger(row.processedAt) || row.processedAt! < 0 ||
        typeof row.processedBy !== "string" || !row.processedBy) {
      throw new Error("invalid denied knock history");
    }
    if (latest === undefined || row.processedAt! > latest) latest = row.processedAt;
  }
  return latest;
}

export function metadataEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null) return false;
  if (typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const aKeys = Object.keys(a).sort();
  const bKeys = Object.keys(b).sort();
  if (JSON.stringify(aKeys) !== JSON.stringify(bKeys)) return false;
  const aa = a as Record<string, unknown>;
  const bb = b as Record<string, unknown>;
  return aKeys.every((key) => metadataEqual(aa[key], bb[key]));
}

export function toRow(record: KnockRecord): KnockRow {
  validateScope(record.scope);
  return { ...record, scopeKey: scopeKey(record.scope) };
}

export function fromRow(row: KnockRow): KnockRecord {
  const {
    scopeKey: _scopeKey,
    __haruspexK1Quarantined: _quarantined,
    __haruspexK1ClaimId: _claimId,
    __haruspexK1ClaimState: _claimState,
    __haruspexK1ClaimDecision: _claimDecision,
    __haruspexK1FinalResult: _finalResult,
    ...record
  } = row;
  return record;
}

export function exactResult(a: KnockPolicyResult, b: KnockPolicyResult): boolean {
  if (a.grantedRole !== b.grantedRole) return false;
  if (a.grantedResourceIds === undefined && b.grantedResourceIds === undefined) return true;
  if (!a.grantedResourceIds || !b.grantedResourceIds) return false;
  if (a.grantedResourceIds.length !== b.grantedResourceIds.length) return false;
  return a.grantedResourceIds.every((value, index) => value === b.grantedResourceIds![index]);
}
