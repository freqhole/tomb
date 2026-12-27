import type {
  AppGrantBody,
  AuthorizationPolicy,
  Caller,
  Scope,
  Verb,
  AuthorizationDecision,
} from "./scope.js";
import type { ExtRegistry } from "../../record/ext_registry.js";

export type {
  AppGrantBody, AuthorizationDecision, AuthorizationPolicy, Caller, Scope, ScopedVerb,
  UnlistedAppPolicy, Verb,
} from "./scope.js";

const datasets = new Set(["profile", "friends", "contacts", "groups", "inbox", "policy"]);

export function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

export function authorizationPolicyParts(value: unknown): Required<AuthorizationPolicy> | undefined {
  if (!isRecord(value) || Object.keys(value).some((key) => key !== "family_apps" && key !== "unlisted")) {
    return undefined;
  }
  const familyApps = Object.hasOwn(value, "family_apps") ? value.family_apps : [];
  const unlisted = Object.hasOwn(value, "unlisted") ? value.unlisted : "prompt";
  if (!Array.isArray(familyApps) ||
      Array.from(familyApps).some((app: unknown) => typeof app !== "string" || !app) ||
      (unlisted !== "prompt" && unlisted !== "deny")) return undefined;
  return { family_apps: familyApps, unlisted };
}

export function validTime(value: unknown): value is number {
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
  if (value.kind === "action") {
    return hasKeys(value, ["kind", "name"]) && validActionName(value.name);
  }
  return false;
}

const MAX_ACTION_NAME = 64;
const ACTION_NAME = /^[a-z0-9_-]+:[a-z0-9_-]+$/;

/** `<area>:<action>`, each part lowercase ascii letters, digits, `_` or `-`. */
function validActionName(name: unknown): name is string {
  return typeof name === "string" && name.length <= MAX_ACTION_NAME && ACTION_NAME.test(name);
}

export function validGrantFields(value: unknown): value is AppGrantBody {
  if (!isRecord(value) ||
      !["app", "scopes", "granted_at", "expires_at"].every((key) => Object.hasOwn(value, key)) ||
      typeof value.app !== "string" || !value.app || !Array.isArray(value.scopes) ||
      !validTime(value.granted_at)) return false;
  const grantedAt = value.granted_at;
  if (value.expires_at !== null && (!validTime(value.expires_at) || value.expires_at <= grantedAt)) return false;
  return Array.from(value.scopes).every((entry: unknown) =>
    isRecord(entry) && hasKeys(entry, ["scope", "verb"]) &&
    (entry.verb === "read" || entry.verb === "write") && validScope(entry.scope)
  );
}

function validGrant(value: unknown): value is AppGrantBody {
  return isRecord(value) && hasKeys(value, ["app", "scopes", "granted_at", "expires_at"]) &&
    validGrantFields(value);
}

function scopesMatch(left: Scope, right: Scope): boolean {
  switch (left.kind) {
    case "dataset":
      return right.kind === "dataset" && left.name === right.name;
    case "ext_namespace":
      return right.kind === "ext_namespace" && left.namespace === right.namespace;
    case "action":
      return right.kind === "action" && left.name === right.name;
    default:
      return false;
  }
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
  const apps = authorizationPolicyParts(policy);
  if (!isRecord(caller) || !hasKeys(caller, ["app"]) || typeof caller.app !== "string" || !caller.app ||
      !apps ||
      !Array.isArray(grants) || !Array.from(grants).every(validGrant) || !validTime(now) ||
      (verb !== "read" && verb !== "write") || !validScope(scope) ||
      registry == null || typeof registry.get !== "function") return "deny";
  let owner: string | undefined;
  try {
    const spec = scope.kind === "ext_namespace" ? registry.get(scope.namespace) : undefined;
    if (spec !== undefined && (typeof spec.owner !== "string" || !spec.owner)) return "deny";
    owner = spec?.owner;
  } catch {
    return "deny";
  }
  const matching = grants.filter((grant) => grantMatches(grant, caller, scope, verb));
  if (matching.some((grant) => grant.granted_at <= now &&
      (grant.expires_at === null || grant.expires_at > now))) return "allow";
  if (matching.length > 0) return "deny";
  if (scope.kind === "ext_namespace" && verb === "write" && caller.app === owner) return "allow";
  if (scope.kind !== "action" && apps.family_apps.includes(caller.app)) {
    if (scope.kind === "dataset" && scope.name === "policy" && verb === "write") return "deny";
    if (scope.kind === "ext_namespace" && scope.namespace && owner !== caller.app) return "deny";
    return "allow";
  }
  return apps.unlisted === "deny" ? "deny" : "needs_prompt";
}
