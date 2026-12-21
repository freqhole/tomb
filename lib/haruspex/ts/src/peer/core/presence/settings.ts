// one small stored setting of the peer core: who may see it online. it lives in an opaque social
// record, so it survives a restart and needs no schema of its own.

import { DEFAULT_RECORD_LIMITS } from "../../../record/extra.js";
import { parsePresenceAudience, type PresenceAudience } from "../../../social/profile/presence.js";
import { RecordIdSchema } from "../../../social/core/primitives.js";
import type { CoreContext } from "../context.js";

const SETTING_KIND = "peer_core_setting";
const AUDIENCE_ID = RecordIdSchema.parse("presence_audience");

/** the stored audience, or undefined when none was ever chosen. a stored value that is not understood reads as nobody. */
export async function loadPresenceAudience(ctx: CoreContext): Promise<PresenceAudience | undefined> {
  const tx = await ctx.store.begin();
  try {
    const record = await tx.loadOpaque(SETTING_KIND, AUDIENCE_ID, DEFAULT_RECORD_LIMITS);
    if (record === null || record.deletedAt !== null) return undefined;
    const value = record.value;
    return parsePresenceAudience(typeof value === "object" && value !== null && !Array.isArray(value)
      ? value.audience
      : undefined);
  } finally {
    await tx.rollback();
  }
}

export async function savePresenceAudience(ctx: CoreContext, audience: PresenceAudience): Promise<void> {
  const tx = await ctx.store.begin();
  try {
    const existing = await tx.loadOpaque(SETTING_KIND, AUDIENCE_ID, DEFAULT_RECORD_LIMITS);
    await tx.compareExchangeOpaque(SETTING_KIND, AUDIENCE_ID, existing?.revision ?? null, {
      recordKind: SETTING_KIND,
      id: AUDIENCE_ID,
      revision: (existing?.revision ?? -1) + 1,
      updatedAt: ctx.clock.now(),
      deletedAt: null,
      version: 1,
      value: { audience },
    }, DEFAULT_RECORD_LIMITS);
    await tx.commit();
  } catch (error) {
    await tx.rollback().catch(() => undefined);
    throw error;
  }
}
