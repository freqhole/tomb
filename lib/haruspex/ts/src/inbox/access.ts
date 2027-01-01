import { ExtRegistry } from "../record/ext_registry.js";
import type { RecordLimits } from "../record/extra.js";
import { authorize } from "../social/access/rules.js";
import type { AppGrantBody, AuthorizationPolicy, Caller, Scope, Verb } from "../social/access/scope.js";
import type { RecordId, UnixMillis } from "../social/core/primitives.js";
import { NO_EXPIRY_AT, type InboxAction, type InboxItem, type InboxQuery, type InboxStore, type InboxStoreError, type Result } from "./model.js";
import { inboxItemToWire } from "./record.js";

export type InboxReadError =
  | { kind: "denied" }
  | { kind: "needs-prompt" }
  | { kind: "store"; error: InboxStoreError };

export type InboxWriteError =
  | { kind: "denied" }
  | { kind: "needs-prompt" }
  | { kind: "invalid-action" }
  | { kind: "unavailable" }
  | { kind: "store"; error: InboxStoreError };

/** the caller and authorization data must come from trusted app-owned providers. */
export async function listInboxAuthorized(
  caller: Caller,
  query: InboxQuery,
  now: UnixMillis,
  policy: AuthorizationPolicy,
  grants: readonly AppGrantBody[],
  registry: ExtRegistry,
  limits: RecordLimits,
  store: InboxStore,
): Promise<Result<InboxItem[], InboxReadError>> {
  const check = (scope: Scope): InboxReadError | undefined => {
    const decision = authorize(policy, grants, registry, caller, scope, "read", now);
    if (decision === "allow") return undefined;
    return { kind: decision === "needs_prompt" ? "needs-prompt" : "denied" };
  };
  const denied = check({ kind: "dataset", name: "inbox" });
  if (denied) return { ok: false, error: denied };
  if (!limits) {
    return { ok: false, error: { kind: "store", error: { kind: "invalid-item" } } };
  }
  const selectedLimits = { maxBytes: limits.maxBytes, maxDepth: limits.maxDepth };
  if (!Number.isSafeInteger(selectedLimits.maxBytes) || selectedLimits.maxBytes < 0 ||
      !Number.isSafeInteger(selectedLimits.maxDepth) || selectedLimits.maxDepth < 0 ||
      !Number.isSafeInteger(query.limit) || query.limit < 0 || query.limit > 0xffff_ffff) {
    return { ok: false, error: { kind: "store", error: { kind: "invalid-item" } } };
  }
  const result = await store.list(query);
  if (!result.ok) return { ok: false, error: { kind: "store", error: result.error } };
  for (const item of result.value) {
    try {
      inboxItemToWire(item, { registry, limits: selectedLimits });
    } catch {
      return { ok: false, error: { kind: "store", error: { kind: "invalid-item" } } };
    }
    for (const namespace of Object.keys(item.ext)) {
      const error = check({ kind: "ext_namespace", namespace });
      if (error) return { ok: false, error };
    }
  }
  return { ok: true, value: result.value };
}

/** the caller and authorization data must come from trusted app-owned providers. */
export async function dispatchInboxAuthorized(
  caller: Caller,
  id: RecordId,
  expectedRev: number,
  action: InboxAction,
  now: UnixMillis,
  policy: AuthorizationPolicy,
  grants: readonly AppGrantBody[],
  registry: ExtRegistry,
  limits: RecordLimits,
  store: InboxStore,
): Promise<Result<void, InboxWriteError>> {
  const check = (
    scope: Scope, verb: Verb, selectedCaller: Caller, selectedPolicy: AuthorizationPolicy,
    selectedGrants: readonly AppGrantBody[], selectedRegistry: ExtRegistry,
  ): InboxWriteError | undefined => {
    const decision = authorize(selectedPolicy, selectedGrants, selectedRegistry, selectedCaller, scope, verb, now);
    if (decision === "allow") return undefined;
    return { kind: decision === "needs_prompt" ? "needs-prompt" : "denied" };
  };
  const dataset: Scope = { kind: "dataset", name: "inbox" };
  for (const verb of ["read", "write"] as const) {
    const error = check(dataset, verb, caller, policy, grants, registry);
    if (error) return { ok: false, error };
  }
  if (action !== "dismiss") return { ok: false, error: { kind: "unavailable" } };
  if (!limits || !Number.isSafeInteger(limits.maxBytes) || limits.maxBytes < 0 ||
      !Number.isSafeInteger(limits.maxDepth) || limits.maxDepth < 0) {
    return { ok: false, error: { kind: "store", error: { kind: "invalid-item" } } };
  }
  const selectedLimits = { maxBytes: limits.maxBytes, maxDepth: limits.maxDepth };
  let context: { caller: Caller; policy: AuthorizationPolicy; grants: readonly AppGrantBody[] };
  const selectedRegistry = new ExtRegistry();
  try {
    context = structuredClone({ caller, policy, grants });
    for (const namespace of registry.namespaces()) {
      const spec = registry.get(namespace);
      if (!spec || spec.namespace !== namespace) return { ok: false, error: { kind: "denied" } };
      selectedRegistry.register({ ...spec, carriageKinds: [...spec.carriageKinds] });
    }
  } catch {
    return { ok: false, error: { kind: "denied" } };
  }
  for (const verb of ["read", "write"] as const) {
    const error = check(dataset, verb, context.caller, context.policy, context.grants, selectedRegistry);
    if (error) return { ok: false, error };
  }
  const loaded = await store.get(id);
  if (!loaded.ok) return { ok: false, error: { kind: "store", error: loaded.error } };
  if (!loaded.value) return { ok: false, error: { kind: "store", error: { kind: "not-found" } } };
  const item = loaded.value;
  try {
    inboxItemToWire(item, { registry: selectedRegistry, limits: selectedLimits });
  } catch {
    return { ok: false, error: { kind: "store", error: { kind: "invalid-item" } } };
  }
  for (const namespace of Object.keys(item.ext)) {
    for (const verb of ["read", "write"] as const) {
      const error = check(
        { kind: "ext_namespace", namespace }, verb,
        context.caller, context.policy, context.grants, selectedRegistry,
      );
      if (error) return { ok: false, error };
    }
  }
  if (!Number.isSafeInteger(expectedRev) || expectedRev < 0 || item.rev !== expectedRev) {
    return { ok: false, error: { kind: "store", error: { kind: "revision-conflict" } } };
  }
  if (item.deleted_at !== null ||
      (item.expiresAt !== NO_EXPIRY_AT && item.expiresAt <= now) ||
      !item.actions.includes("dismiss")) {
    return { ok: false, error: { kind: "invalid-action" } };
  }
  const changed = await store.setState(id, expectedRev, "dismissed", now);
  if (!changed.ok) return { ok: false, error: { kind: "store", error: changed.error } };
  return { ok: true, value: undefined };
}
