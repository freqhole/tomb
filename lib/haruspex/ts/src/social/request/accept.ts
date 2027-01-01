import { FREQHOLE_ROLE_HIERARCHY, type FreqholeRole } from "../../permissions/role-table.js";
import type { FriendEdgeRecord } from "../../record/friend-edge.js";

export type FriendStatus = FriendEdgeRecord["status"];

export type AcceptCondition =
  | { readonly type: "is_friend" }
  | { readonly type: "has_outbound_request" }
  | { readonly type: "friend_status_is"; readonly status: FriendStatus }
  | { readonly type: "vouched_by"; readonly source: string }
  | { readonly type: "known_identity" }
  | { readonly type: "has_access_elsewhere"; readonly service: string; readonly minRole: FreqholeRole }
  | { readonly type: "relayed_by"; readonly kind: "hub" | "friend" }
  | { readonly type: "valid_invite_code" };

export type AcceptAction = "accept" | "pending" | "reject" | "ignore";

export interface AcceptRule {
  readonly when: AcceptCondition;
  readonly then: AcceptAction;
}

export interface AcceptFacts {
  readonly isFriend: boolean;
  readonly hasOutboundRequest: boolean;
  readonly friendStatus: FriendStatus | null;
  readonly knownIdentity: boolean;
  readonly vouchedSources: readonly string[];
  readonly access: readonly { readonly service: string; readonly role: FreqholeRole }[];
  readonly relayedBy: "hub" | "friend" | null;
  readonly validInviteCode: boolean;
}

export type AcceptEvaluation =
  | { kind: "blocked" }
  | { kind: "action"; action: AcceptAction; matchedRuleIndex: number | null };

export type AcceptEvaluationErrorCode =
  | "invalid_rules"
  | "too_many_rules"
  | "invalid_rule"
  | "invalid_facts";

export interface AcceptEvaluationError {
  code: AcceptEvaluationErrorCode;
  message: string;
  ruleIndex?: number;
}

export type AcceptEvaluationResult =
  | { ok: true; value: AcceptEvaluation }
  | { ok: false; error: AcceptEvaluationError };

export const MAX_ACCEPT_RULES = 32;

const roleNames = new Set<FreqholeRole>(["viewer", "member", "admin", "root"]);
const friendStatuses = new Set<FriendStatus>(["pending", "accepted", "allowed", "blocked"]);
const actions = new Set<AcceptAction>(["accept", "pending", "reject", "ignore"]);
const conditionTypes = new Set([
  "is_friend",
  "has_outbound_request",
  "friend_status_is",
  "vouched_by",
  "known_identity",
  "has_access_elsewhere",
  "relayed_by",
  "valid_invite_code",
]);

const DEFAULT_ACCEPT_RULES: readonly AcceptRule[] = Object.freeze([
  Object.freeze({ when: Object.freeze({ type: "is_friend" as const }), then: "accept" as const }),
  Object.freeze({
    when: Object.freeze({ type: "has_outbound_request" as const }),
    then: "accept" as const,
  }),
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every((key) => Object.hasOwn(value, key));
}

function validRole(value: unknown): value is FreqholeRole {
  return typeof value === "string" && roleNames.has(value as FreqholeRole);
}

function validateFacts(value: unknown): value is AcceptFacts {
  if (!isRecord(value) || !hasExactKeys(value, [
    "isFriend",
    "hasOutboundRequest",
    "friendStatus",
    "knownIdentity",
    "vouchedSources",
    "access",
    "relayedBy",
    "validInviteCode",
  ])) return false;
  if (typeof value.isFriend !== "boolean" ||
      typeof value.hasOutboundRequest !== "boolean" ||
      typeof value.knownIdentity !== "boolean" ||
      typeof value.validInviteCode !== "boolean") return false;
  if (value.friendStatus !== null &&
      (typeof value.friendStatus !== "string" ||
       !friendStatuses.has(value.friendStatus as FriendStatus))) return false;
  if (value.relayedBy !== null && value.relayedBy !== "hub" && value.relayedBy !== "friend") {
    return false;
  }
  if (!Array.isArray(value.vouchedSources) ||
      !Array.from(value.vouchedSources).every((source) =>
        typeof source === "string" && source.length > 0
      )) {
    return false;
  }
  if (!Array.isArray(value.access) || !Array.from(value.access).every((grant) =>
    isRecord(grant) &&
    hasExactKeys(grant, ["service", "role"]) &&
    typeof grant.service === "string" &&
    grant.service.length > 0 &&
    validRole(grant.role)
  )) return false;
  return true;
}

function validateCondition(value: unknown): value is AcceptCondition {
  if (!isRecord(value) || typeof value.type !== "string" || !conditionTypes.has(value.type)) {
    return false;
  }
  switch (value.type) {
    case "is_friend":
    case "has_outbound_request":
    case "known_identity":
    case "valid_invite_code":
      return hasExactKeys(value, ["type"]);
    case "friend_status_is":
      return hasExactKeys(value, ["type", "status"]) &&
        typeof value.status === "string" &&
        friendStatuses.has(value.status as FriendStatus);
    case "vouched_by":
      return hasExactKeys(value, ["type", "source"]) &&
        typeof value.source === "string" &&
        value.source.length > 0;
    case "has_access_elsewhere":
      return hasExactKeys(value, ["type", "service", "minRole"]) &&
        typeof value.service === "string" &&
        value.service.length > 0 &&
        validRole(value.minRole);
    case "relayed_by":
      return hasExactKeys(value, ["type", "kind"]) &&
        (value.kind === "hub" || value.kind === "friend");
    default:
      return false;
  }
}

function validateRules(value: unknown):
  | { ok: true; rules: readonly AcceptRule[] }
  | { ok: false; error: AcceptEvaluationError } {
  if (!Array.isArray(value)) {
    return { ok: false, error: { code: "invalid_rules", message: "rules must be an array" } };
  }
  if (value.length > MAX_ACCEPT_RULES) {
    return {
      ok: false,
      error: { code: "too_many_rules", message: `rules must contain at most ${MAX_ACCEPT_RULES} entries` },
    };
  }
  for (let index = 0; index < value.length; index++) {
    const rule: unknown = value[index];
    if (!isRecord(rule) ||
        !hasExactKeys(rule, ["when", "then"]) ||
        !validateCondition(rule.when) ||
        typeof rule.then !== "string" ||
        !actions.has(rule.then as AcceptAction)) {
      return {
        ok: false,
        error: {
          code: "invalid_rule",
          message: "rule must contain a known condition and action",
          ruleIndex: index,
        },
      };
    }
  }
  return { ok: true, rules: value as readonly AcceptRule[] };
}

function matches(condition: AcceptCondition, facts: AcceptFacts): boolean {
  switch (condition.type) {
    case "is_friend":
      return facts.isFriend;
    case "has_outbound_request":
      return facts.hasOutboundRequest;
    case "friend_status_is":
      return facts.friendStatus === condition.status;
    case "vouched_by":
      return facts.vouchedSources.includes(condition.source);
    case "known_identity":
      return facts.knownIdentity;
    case "has_access_elsewhere":
      return facts.access.some((grant) =>
        grant.service === condition.service &&
        FREQHOLE_ROLE_HIERARCHY[grant.role] <= FREQHOLE_ROLE_HIERARCHY[condition.minRole]
      );
    case "relayed_by":
      return facts.relayedBy === condition.kind;
    case "valid_invite_code":
      return facts.validInviteCode;
  }
}

/** returns the shared ordered friend/outbound-request default rules. */
export function defaultAcceptRules(): readonly AcceptRule[] {
  return DEFAULT_ACCEPT_RULES;
}

/**
 * evaluates rules using only trusted, provider-supplied facts. payload claims
 * must never be copied into facts or treated as evidence by this evaluator.
 */
export function evaluateAccept(
  rules: readonly AcceptRule[],
  facts: AcceptFacts,
): AcceptEvaluationResult {
  if (!validateFacts(facts)) {
    return {
      ok: false,
      error: { code: "invalid_facts", message: "facts do not match the accept-facts contract" },
    };
  }
  const validatedRules = validateRules(rules);
  if (!validatedRules.ok) return validatedRules;
  if (facts.friendStatus === "blocked") return { ok: true, value: { kind: "blocked" } };

  for (let index = 0; index < validatedRules.rules.length; index++) {
    const rule = validatedRules.rules[index];
    if (matches(rule.when, facts)) {
      return {
        ok: true,
        value: { kind: "action", action: rule.then, matchedRuleIndex: index },
      };
    }
  }
  return {
    ok: true,
    value: { kind: "action", action: "pending", matchedRuleIndex: null },
  };
}
