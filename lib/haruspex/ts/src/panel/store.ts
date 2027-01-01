import { listInboxAuthorized, type InboxReadError } from "../inbox/access.js";
import type { InboxStore, Result } from "../inbox/model.js";
import type { ExtRegistry } from "../record/ext_registry.js";
import type { RecordLimits } from "../record/extra.js";
import type { UnixMillis } from "../social/core/primitives.js";
import type { AppGrantBody, AuthorizationPolicy, Caller } from "../social/access/scope.js";
import { projectInboxItems, type InboxPanelInput } from "./view-model.js";

/** authorization inputs and caller identity must come from the trusted host. */
export async function loadInboxPanel(
  caller: Caller,
  now: UnixMillis,
  policy: AuthorizationPolicy,
  grants: readonly AppGrantBody[],
  registry: ExtRegistry,
  limits: RecordLimits,
  store: InboxStore,
  limit: number,
  handled = false,
): Promise<Result<InboxPanelInput, InboxReadError>> {
  const items = await listInboxAuthorized(caller, { limit, states: handled ? ["accepted", "declined", "dismissed"] : ["new", "seen"] },
    now, policy, grants, registry, limits, store);
  if (!items.ok) return items;
  const muted = new Map<string, boolean>();
  for (const item of items.value) {
    if (!muted.has(item.app)) {
      const result = await store.isAppMuted(item.app);
      if (!result.ok) return { ok: false, error: { kind: "store", error: result.error } };
      muted.set(item.app, result.value);
    }
  }
  return { ok: true, value: projectInboxItems(items.value.filter(item => !muted.get(item.app)), now) };
}
