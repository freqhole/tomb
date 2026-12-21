// the version policy and the pure function that judges a peer against it. a policy is data owned
// by the app or the user. haruspex evaluates it and reports a verdict; it never cuts anyone off on
// its own. there is no clock here: `until` is returned as given and the caller compares it.

import type { Agreed } from "../protocol/features.js";
import { isAgentName, type AgentInfo } from "./agent.js";
import {
  compareSemver,
  formatSemver,
  parseSemver,
  rangeContains,
  versionRange,
  type Semver,
  type VersionRange,
} from "./semver.js";

/** the largest time value a policy may carry, the same bound as other millisecond timestamps. */
const MAX_UNTIL = Number.MAX_SAFE_INTEGER;

/** what to do with a peer that reports no usable agent. */
export type OnUnknown = "allow" | "deny";

export interface DeprecatedRange {
  readonly range: VersionRange;
  readonly reason?: string;
  /** when the policy owner expects to raise the minimum; returned as given. */
  readonly until?: number;
}

export interface PolicyRule {
  readonly agent: string;
  readonly min?: Semver;
  readonly reason?: string;
  readonly deprecated: readonly DeprecatedRange[];
}

export interface VersionPolicy {
  readonly onUnknown: OnUnknown;
  readonly rules: readonly PolicyRule[];
}

export type Verdict =
  | { readonly kind: "ok" }
  | { readonly kind: "deprecated"; readonly reason?: string; readonly until?: number }
  | { readonly kind: "update-required"; readonly min: string; readonly reason?: string }
  | { readonly kind: "unknown"; readonly action: OnUnknown };

export type PolicyResult =
  | { readonly ok: true; readonly value: VersionPolicy }
  | { readonly ok: false; readonly error: string };

class PolicyFailure extends Error {}

function invalid(reason: string): never {
  throw new PolicyFailure(`invalid version policy: ${reason}`);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalText(object: Record<string, unknown>, key: string): string | undefined {
  const value = object[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") invalid(`${key} must be a string`);
  return value;
}

function versionField(object: Record<string, unknown>, key: string): Semver {
  const parsed = parseSemver(object[key]);
  if (!parsed.ok) invalid(`${key}: ${parsed.error}`);
  return parsed.value;
}

function parseRange(value: unknown): DeprecatedRange {
  if (!isObject(value)) invalid("a deprecated range must be an object");
  const range = versionRange(versionField(value, "from"), versionField(value, "to"));
  if (!range.ok) invalid(range.error);
  const until = value.until;
  if (until !== undefined &&
      !(typeof until === "number" && Number.isInteger(until) && until >= 0 && until <= MAX_UNTIL)) {
    invalid("until must be a non-negative integer time");
  }
  const reason = optionalText(value, "reason");
  return {
    range: range.value,
    ...(reason === undefined ? {} : { reason }),
    ...(until === undefined ? {} : { until }),
  };
}

function parseRule(value: unknown): PolicyRule {
  if (!isObject(value)) invalid("a rule must be an object");
  if (!isAgentName(value.agent)) invalid("a rule agent must be 1 to 64 bytes");
  const deprecated = value.deprecated;
  if (deprecated !== undefined && !Array.isArray(deprecated)) invalid("deprecated must be an array");
  const reason = optionalText(value, "reason");
  return {
    agent: value.agent,
    ...(value.min === undefined ? {} : { min: versionField(value, "min") }),
    ...(reason === undefined ? {} : { reason }),
    deprecated: (deprecated ?? []).map(parseRange),
  };
}

/**
 * reads and validates a policy: every version must parse, every range must be non-empty and
 * each agent may have one rule.
 */
export function parseVersionPolicy(value: unknown): PolicyResult {
  try {
    if (!isObject(value)) invalid("a policy must be an object");
    if (value.onUnknown !== "allow" && value.onUnknown !== "deny") invalid("onUnknown must be allow or deny");
    if (!Array.isArray(value.rules)) invalid("rules must be an array");
    const rules = value.rules.map(parseRule);
    if (new Set(rules.map((rule) => rule.agent)).size !== rules.length) invalid("an agent has more than one rule");
    return { ok: true, value: { onUnknown: value.onUnknown, rules } };
  } catch (error) {
    if (error instanceof PolicyFailure) return { ok: false, error: error.message };
    throw error;
  }
}

/**
 * judges a peer. below `min` is update-required, a listed range is deprecated (the first match
 * wins), an agent the policy does not name is ok, and no agent follows `onUnknown`. the agreed
 * features do not change a verdict: an agent is never authority, so anything a version must
 * prevent is enforced by a feature or by the receiver's own checks.
 */
export function evaluatePeer(
  agent: AgentInfo | undefined,
  _features: Agreed,
  policy: VersionPolicy,
): Verdict {
  if (agent === undefined) return { kind: "unknown", action: policy.onUnknown };
  const rule = policy.rules.find((candidate) => candidate.agent === agent.name);
  if (rule === undefined) return { kind: "ok" };
  if (rule.min !== undefined && compareSemver(agent.version, rule.min) < 0) {
    return {
      kind: "update-required",
      min: formatSemver(rule.min),
      ...(rule.reason === undefined ? {} : { reason: rule.reason }),
    };
  }
  const entry = rule.deprecated.find((candidate) => rangeContains(candidate.range, agent.version));
  if (entry === undefined) return { kind: "ok" };
  return {
    kind: "deprecated",
    ...(entry.reason === undefined ? {} : { reason: entry.reason }),
    ...(entry.until === undefined ? {} : { until: entry.until }),
  };
}
