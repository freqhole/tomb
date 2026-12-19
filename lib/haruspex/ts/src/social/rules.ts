import type {
  AppGrantBody,
  AuthorizationPolicy,
  Caller,
  Scope,
  Verb,
  AuthorizationDecision,
} from "./scope.js";
import type { ExtRegistry } from "../record/ext_registry.js";

export type { AppGrantBody, AuthorizationDecision, AuthorizationPolicy, Caller, Scope, ScopedVerb, Verb } from "./scope.js";

const datasets = new Set(["profile", "friends", "contacts", "groups", "inbox", "policy"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function validTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validScope(value: unknown): value is Scope {
  if (!isRecord(value)) return false;
  if (value.kind === "dataset") {
    return hasKeys(value, ["kind", "name"]) && typeof value.name === "string" && datasets.has(value.name);
  }
  if (value.kind === "ext_namespace") {
    return hasKeys(value, ["kind", "namespace"]) &&
      typeof value.namespace === "string" && value.namespace.length > 0;
  }
  return false;
}

function validGrant(value: unknown): value is AppGrantBody {
  if (!isRecord(value) || !hasKeys(value, ["app", "scopes", "granted_at", "expires_at"]) ||
      typeof value.app !== "string" || !value.app || !Array.isArray(value.scopes) ||
      !validTime(value.granted_at)) return false;
  const grantedAt = value.granted_at;
  if (value.expires_at !== null && (!validTime(value.expires_at) || value.expires_at <= grantedAt)) return false;
  return Array.from(value.scopes).every((entry: unknown) =>
    isRecord(entry) && hasKeys(entry, ["scope", "verb"]) &&
    (entry.verb === "read" || entry.verb === "write") && validScope(entry.scope)
  );
}

function scopesMatch(left: Scope, right: Scope): boolean {
  return left.kind === right.kind &&
    (left.kind === "dataset"
      ? right.kind === "dataset" && left.name === right.name
      : right.kind === "ext_namespace" && left.namespace === right.namespace);
}

function grantMatches(grant: AppGrantBody, caller: Caller, scope: Scope, verb: Verb): boolean {
  return grant.app === caller.app &&
    grant.scopes.some((granted) => granted.verb === verb && scopesMatch(granted.scope, scope));
}

export function authorize(
  policy: AuthorizationPolicy,
  grants: readonly AppGrantBody[],
  registry: Pick<ExtRegistry, "get">,
  caller: Caller,
  scope: Scope,
  verb: Verb,
  now: number,
): AuthorizationDecision {
  if (!isRecord(caller) || !hasKeys(caller, ["app"]) || typeof caller.app !== "string" || !caller.app ||
      !isRecord(policy) || !hasKeys(policy, ["family_apps"]) || !Array.isArray(policy.family_apps) ||
      Array.from(policy.family_apps).some((app: unknown) => typeof app !== "string" || !app) ||
      !Array.isArray(grants) || !Array.from(grants).every(validGrant) || !validTime(now) ||
      (verb !== "read" && verb !== "write") || !validScope(scope)) return "deny";
  const matching = grants.filter((grant) => grantMatches(grant, caller, scope, verb));
  if (matching.some((grant) => grant.granted_at <= now &&
      (grant.expires_at === null || grant.expires_at > now))) return "allow";
  if (matching.length > 0) return "deny";
  const owner = scope.kind === "ext_namespace" ? registry.get(scope.namespace)?.owner : undefined;
  if (scope.kind === "ext_namespace" && verb === "write" && caller.app === owner) return "allow";
  if (policy.family_apps.includes(caller.app)) {
    if (scope.kind === "dataset" && scope.name === "policy" && verb === "write") return "deny";
    if (scope.kind === "ext_namespace" && scope.namespace && owner !== caller.app) return "deny";
    return "allow";
  }
  return "needs_prompt";
}
