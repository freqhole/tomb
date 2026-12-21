// one small stored setting of the peer core: who may see it online. it lives in an opaque social
// record, so it survives a restart and needs no schema of its own.

import { DEFAULT_RECORD_LIMITS } from "../../../record/extra.js";
import type { PresenceAudience } from "../../../social/profile/presence.js";
import type { Reachability } from "../../../social/profile/reachability.js";
import { RecordIdSchema } from "../../../social/core/primitives.js";
import type { CoreContext } from "../context.js";

const SETTING_KIND = "peer_core_setting";
const POLICY_ID = RecordIdSchema.parse("presence_audience");

function settingsValue(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : { audience: "nobody" };
}

export async function loadSettings(ctx: CoreContext): Promise<Record<string, unknown>> {
  const tx = await ctx.store.begin();
  try {
    const record = await tx.loadOpaque(SETTING_KIND, POLICY_ID, DEFAULT_RECORD_LIMITS);
    return record === null || record.deletedAt !== null ? {} : settingsValue(record.value);
  } finally {
    await tx.rollback();
  }
}

export async function saveSettings(
  ctx: CoreContext, change: { audience: PresenceAudience } | { reachability: Reachability },
): Promise<void> {
  const tx = await ctx.store.begin();
  try {
    const existing = await tx.loadOpaque(SETTING_KIND, POLICY_ID, DEFAULT_RECORD_LIMITS);
    await tx.compareExchangeOpaque(SETTING_KIND, POLICY_ID, existing?.revision ?? null, {
      recordKind: SETTING_KIND,
      id: POLICY_ID,
      revision: (existing?.revision ?? -1) + 1,
      updatedAt: ctx.clock.now(),
      deletedAt: null,
      version: 1,
      value: { ...(existing?.deletedAt === null ? settingsValue(existing.value) : {}), ...change },
    }, DEFAULT_RECORD_LIMITS);
    await tx.commit();
  } catch (error) {
    await tx.rollback().catch(() => undefined);
    throw error;
  }
}
